import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SERVER_URL } from "./config.js";

export interface TokenOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveBridgeHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GEMINI_BRIDGE_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".gemini-web-bridge");
}

export function resolveTokenPath(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome(env);
  return path.join(base, "token");
}

export function resolveDiagnosticsDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome(env);
  return path.join(base, "diagnostics");
}

export function resolvePidPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome(env);
  return path.join(base, "server.pid");
}

export function resolveLogPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome(env);
  return path.join(base, "server.log");
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Windows ACLs may reject POSIX chmod; ignore gracefully.
  }
}

export function readToken(options: TokenOptions = {}): string | null {
  const env = options.env ?? process.env;
  const fromEnv = env.GEMINI_BRIDGE_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const tokenPath = resolveTokenPath(options.homeDir, env);
  try {
    const content = fs.readFileSync(tokenPath, "utf8").trim();
    return content.length > 0 ? content : null;
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function readOrCreateToken(options: TokenOptions = {}): {
  token: string;
  tokenPath: string;
  created: boolean;
} {
  const env = options.env ?? process.env;
  const tokenPath = resolveTokenPath(options.homeDir, env);
  const fromEnv = env.GEMINI_BRIDGE_TOKEN?.trim();
  if (fromEnv) {
    return { token: fromEnv, tokenPath, created: false };
  }

  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      return { token: existing, tokenPath, created: false };
    }
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code !== "ENOENT") {
      throw err;
    }
  }

  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);

  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  safeChmod(tokenPath, 0o600);

  return { token, tokenPath, created: true };
}

export function resolveServerUrl(
  cliUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = cliUrl?.trim() || env.GEMINI_BRIDGE_URL?.trim() || DEFAULT_SERVER_URL;
  return raw.replace(/\/+$/, "");
}

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[") && !trimmed.endsWith("]")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export * from "./context.js";
export * from "./sessions.js";
