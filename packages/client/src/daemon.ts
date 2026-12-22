import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HOST, DEFAULT_PORT } from "@gemini-web-bridge/shared";
import {
  formatHostForUrl,
  readOrCreateToken,
  readToken,
  resolveBridgeHome,
  resolveLogPath,
  resolvePidPath,
  resolveServerUrl,
} from "@gemini-web-bridge/shared/node";
import { createClient } from "./client.js";

interface PidFileInfo {
  pid: number;
  host?: string;
  port?: number;
  url?: string;
  startedAt?: string;
}

const START_LOCK_RETRY_MS = 100;
const START_LOCK_STALE_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveStartLockPath(homeDir?: string): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome();
  return path.join(base, "server.start.lock");
}

async function withStartLock<T>(
  homeDir: string | undefined,
  waitMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = resolveStartLockPath(homeDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(waitMs, 50);
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for bridge daemon startup lock (${lockPath}).`);
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > START_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === "ENOENT") {
          continue;
        }
        // Non-ENOENT errors (e.g. EPERM/EACCES/EISDIR) must back off toward the deadline.
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for bridge daemon startup lock (${lockPath}).`);
      }
      await sleep(START_LOCK_RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup errors if the lockfile was already removed.
    }
  }
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function resolveServerMainPath(): string {
  try {
    const resolved = import.meta.resolve("@gemini-web-bridge/server");
    const indexPath = fileURLToPath(resolved);
    return path.join(path.dirname(indexPath), "main.js");
  } catch {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, "../../../server/dist/src/main.js");
  }
}

function readPidFile(homeDir?: string): PidFileInfo | null {
  const pidPath = resolvePidPath(homeDir);
  try {
    const raw = fs.readFileSync(pidPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PidFileInfo>;
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        host: parsed.host,
        port: parsed.port,
        url: parsed.url,
        startedAt: parsed.startedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function removePidFile(homeDir?: string): void {
  try {
    fs.unlinkSync(resolvePidPath(homeDir));
  } catch {
    // Ignore missing files.
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isHealthy(url: string, timeoutMs = 800): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const client = createClient({ url, token: "unused" });
    await client.health(controller.signal);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface StartDaemonOptions {
  host?: string;
  port?: number;
  homeDir?: string;
  token?: string;
  waitMs?: number;
  waitForExtensionMs?: number;
}

export interface StartDaemonResult {
  started: boolean;
  alreadyRunning: boolean;
  extensionConnected: boolean;
  pid: number | null;
  url: string;
  logPath: string;
}

async function waitForExtensionConnected(
  url: string,
  token: string,
  homeDir: string | undefined,
  waitMs: number,
): Promise<boolean> {
  const client = createClient({ url, token, homeDir });
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const status = await client.status();
      if (status.extensionConnected) {
        return true;
      }
    } catch {
      // Ignore transient status error while starting.
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(250);
  }
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<StartDaemonResult> {
  const host = options.host?.trim() || process.env.GEMINI_BRIDGE_HOST?.trim() || DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const url = `http://${formatHostForUrl(host)}:${port}`;
  const logPath = resolveLogPath(options.homeDir);
  const waitMs = options.waitMs ?? 6_000;
  const waitForExtensionMs = options.waitForExtensionMs ?? 0;

  return withStartLock(options.homeDir, waitMs, async () => {
    // Re-check health after acquiring the startup lock so concurrent callers coalesce onto one daemon.
    if (await isHealthy(url)) {
      const existingPid = readPidFile(options.homeDir)?.pid ?? null;
      const token = options.token ?? readToken({ homeDir: options.homeDir });
      let extensionConnected = false;
      if (token) {
        extensionConnected = await waitForExtensionConnected(url, token, options.homeDir, 0);
      }
      return {
        started: false,
        alreadyRunning: true,
        extensionConnected,
        pid: existingPid,
        url,
        logPath,
      };
    }

    // Ensure token exists before spawning the background server.
    if (!options.token) {
      readOrCreateToken({ homeDir: options.homeDir });
    }

    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logFd = fs.openSync(logPath, "a");

    const serverMain = resolveServerMainPath();
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GEMINI_BRIDGE_HOST: host,
      GEMINI_BRIDGE_PORT: String(port),
    };
    if (options.homeDir) {
      childEnv.GEMINI_BRIDGE_HOME = options.homeDir;
    }
    if (options.token) {
      childEnv.GEMINI_BRIDGE_TOKEN = options.token;
    }

    let pid: number | null = null;
    try {
      const child = spawn(process.execPath, [serverMain], {
        env: childEnv,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
      });
      pid = child.pid ?? null;
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (await isHealthy(url)) {
        const pidInfo = readPidFile(options.homeDir);
        const token = options.token ?? readToken({ homeDir: options.homeDir });
        const extensionConnected =
          token && waitForExtensionMs > 0
            ? await waitForExtensionConnected(url, token, options.homeDir, waitForExtensionMs)
            : false;
        return {
          started: true,
          alreadyRunning: false,
          extensionConnected,
          pid: pidInfo?.pid ?? pid,
          url,
          logPath,
        };
      }
      await sleep(150);
    }

    throw new Error(
      `Background bridge server failed to become healthy at ${url}. Check logs at ${logPath}.`,
    );
  });
}

export interface EnsureServerOptions {
  url: string;
  token?: string;
  homeDir?: string;
  autoStart: boolean;
  waitForExtensionMs?: number;
}

export async function ensureServerRunning(options: EnsureServerOptions): Promise<boolean> {
  if (await isHealthy(options.url)) {
    return false;
  }

  if (!options.autoStart || !isLoopbackUrl(options.url)) {
    return false;
  }

  const parsed = new URL(options.url);
  const host = parsed.hostname === "localhost" ? "127.0.0.1" : parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : DEFAULT_PORT;

  const result = await startDaemon({
    host,
    port,
    homeDir: options.homeDir,
    token: options.token,
    waitForExtensionMs: options.waitForExtensionMs ?? 4_000,
  });

  return result.started;
}

export interface StopDaemonOptions {
  url?: string;
  token?: string;
  homeDir?: string;
  waitMs?: number;
}

export async function stopDaemon(options: StopDaemonOptions = {}): Promise<{
  stopped: boolean;
  method: "http" | "pid" | "not_running";
  url: string;
}> {
  const pidInfo = readPidFile(options.homeDir);
  const requestedUrl = options.url ? resolveServerUrl(options.url) : undefined;
  const url =
    requestedUrl ??
    (pidInfo?.url ? resolveServerUrl(pidInfo.url) : `http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
  const pidMatchesTarget =
    !requestedUrl || !pidInfo?.url || requestedUrl === resolveServerUrl(pidInfo.url);
  const waitMs = options.waitMs ?? 5_000;

  if (await isHealthy(url)) {
    const token = options.token ?? readToken({ homeDir: options.homeDir });
    if (token) {
      try {
        const client = createClient({ url, token, homeDir: options.homeDir });
        await client.shutdown();
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (!(await isHealthy(url, 400))) {
            if (pidMatchesTarget) {
              removePidFile(options.homeDir);
            }
            return { stopped: true, method: "http", url };
          }
          await sleep(150);
        }
      } catch {
        // Fall through to PID kill fallback.
      }
    }
  }

  if (pidInfo && pidMatchesTarget) {
    try {
      process.kill(pidInfo.pid, "SIGTERM");
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        if (!isProcessAlive(pidInfo.pid) && !(await isHealthy(url, 300))) {
          removePidFile(options.homeDir);
          return { stopped: true, method: "pid", url };
        }
        await sleep(150);
      }
    } catch {
      removePidFile(options.homeDir);
      return { stopped: false, method: "not_running", url };
    }
  }

  if (pidMatchesTarget) {
    removePidFile(options.homeDir);
  }
  return { stopped: false, method: "not_running", url };
}
