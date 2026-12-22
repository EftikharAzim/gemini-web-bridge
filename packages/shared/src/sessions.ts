import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "./errors.js";
import { resolveBridgeHome } from "./node.js";
import { normalizeThinkingLevel } from "./protocol.js";
import type { ThinkingLevel } from "./protocol.js";

export interface SessionRecord {
  name: string;
  conversationId: string;
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  createdAt: string;
  updatedAt: string;
  turns: number;
}

export interface SessionStoreOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SessionUpsertInput {
  conversationId: string;
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  incrementTurns?: boolean;
}

const SESSION_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidSessionName(name: string): boolean {
  return SESSION_NAME_PATTERN.test(name);
}

function assertValidSessionName(name: string): void {
  if (!isValidSessionName(name)) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Invalid session name "${name}". Use 1-64 letters, numbers, dots, underscores, or hyphens.`,
    );
  }
}

export function resolveSessionsPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = homeDir ? path.resolve(homeDir) : resolveBridgeHome(env);
  return path.join(base, "sessions.json");
}

const LOCK_RETRY_MS = 20;
const LOCK_WAIT_MS = 1_500;
const LOCK_STALE_MS = 10_000;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

function withSessionsLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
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
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared between open and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `Timed out acquiring session store lock (${lockPath}).`,
        );
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup errors if the lockfile was already removed.
    }
  }
}

function saveSessionsMap(
  sessions: Record<string, SessionRecord>,
  options: SessionStoreOptions = {},
): void {
  const filePath = resolveSessionsPath(options.homeDir, options.env);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.sessions.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(sessions, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore missing temp file.
    }
    throw err;
  }
}

export function loadSessions(options: SessionStoreOptions = {}): Record<string, SessionRecord> {
  const filePath = resolveSessionsPath(options.homeDir, options.env);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, SessionRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        isValidSessionName(key) &&
        value &&
        typeof value === "object" &&
        typeof (value as SessionRecord).conversationId === "string"
      ) {
        const rec = value as SessionRecord;
        result[key] = {
          name: key,
          conversationId: rec.conversationId,
          model: rec.model ?? null,
          thinkingLevel: normalizeThinkingLevel(rec.thinkingLevel),
          createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
          updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
          turns: typeof rec.turns === "number" && Number.isFinite(rec.turns) ? rec.turns : 0,
        };
      }
    }
    return result;
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return {};
    }
    throw err;
  }
}

export function getSession(name: string, options: SessionStoreOptions = {}): SessionRecord | null {
  assertValidSessionName(name);
  const sessions = loadSessions(options);
  return sessions[name] ?? null;
}

export function upsertSession(
  name: string,
  update: SessionUpsertInput,
  options: SessionStoreOptions = {},
): SessionRecord {
  assertValidSessionName(name);
  const filePath = resolveSessionsPath(options.homeDir, options.env);
  return withSessionsLock(filePath, () => {
    const sessions = loadSessions(options);
    const existing = sessions[name];
    const nowIso = new Date().toISOString();
    const sameConv = existing?.conversationId === update.conversationId;
    const increment = update.incrementTurns ?? true;

    const record: SessionRecord = {
      name,
      conversationId: update.conversationId,
      model: update.model !== undefined ? update.model : (existing?.model ?? null),
      thinkingLevel:
        update.thinkingLevel !== undefined
          ? update.thinkingLevel
          : (existing?.thinkingLevel ?? null),
      createdAt: sameConv && existing ? existing.createdAt : nowIso,
      updatedAt: nowIso,
      turns: (sameConv && existing ? existing.turns : 0) + (increment ? 1 : 0),
    };

    sessions[name] = record;
    saveSessionsMap(sessions, options);
    return record;
  });
}

export function deleteSession(name: string, options: SessionStoreOptions = {}): boolean {
  assertValidSessionName(name);
  const filePath = resolveSessionsPath(options.homeDir, options.env);
  return withSessionsLock(filePath, () => {
    const sessions = loadSessions(options);
    if (!(name in sessions)) {
      return false;
    }
    delete sessions[name];
    saveSessionsMap(sessions, options);
    return true;
  });
}

export function clearSessions(options: SessionStoreOptions = {}): number {
  const filePath = resolveSessionsPath(options.homeDir, options.env);
  return withSessionsLock(filePath, () => {
    const sessions = loadSessions(options);
    const count = Object.keys(sessions).length;
    if (count > 0) {
      saveSessionsMap({}, options);
    }
    return count;
  });
}

export function listSessions(options: SessionStoreOptions = {}): SessionRecord[] {
  return Object.values(loadSessions(options)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
}
