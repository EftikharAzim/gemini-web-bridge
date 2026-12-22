import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "@gemini-web-bridge/server";
import { PROTOCOL_VERSION } from "@gemini-web-bridge/shared";
import type { ServerToExtensionMessage } from "@gemini-web-bridge/shared";
import { WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_ENTRY = path.resolve(__dirname, "../src/index.js");

interface RpcFrame {
  jsonrpc: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpHarness {
  readonly proc;
  readonly frames: RpcFrame[] = [];
  readonly stderrChunks: string[] = [];
  private buffer = "";
  private waiters: Array<{
    predicate: (frame: RpcFrame) => boolean;
    resolve: (frame: RpcFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(env: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [MCP_ENTRY], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) {
          continue;
        }
        // Assert every stdout line is valid JSON-RPC (no stray logs).
        const parsed = JSON.parse(line) as RpcFrame;
        assert.equal(parsed.jsonrpc, "2.0");
        this.frames.push(parsed);
        this.flushWaiters();
      }
    });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });
  }

  private flushWaiters() {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const w = this.waiters[i]!;
      const found = this.frames.find(w.predicate);
      if (found) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(found);
      }
    }
  }

  send(msg: Record<string, unknown>) {
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  waitFor(predicate: (frame: RpcFrame) => boolean, label: string, timeoutMs = 4_000): Promise<RpcFrame> {
    const existing = this.frames.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for MCP frame: ${label}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async request(id: number | string, method: string, params?: Record<string, unknown>): Promise<RpcFrame> {
    this.send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return this.waitFor((f) => f.id === id, `response id=${String(id)} (${method})`);
  }

  async close(): Promise<number> {
    return new Promise((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve(this.proc.exitCode);
        return;
      }
      this.proc.once("close", (code) => resolve(code ?? 0));
      this.proc.stdin.end();
    });
  }
}

async function connectMockExt(wsUrl: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, {
    headers: { Origin: "chrome-extension://mcp-test-ext" },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      token,
      extensionVersion: "0.1.0-mcp-test",
    }),
  );
  await new Promise<void>((resolve) => {
    ws.on("message", function onAck(raw: Buffer) {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "hello_ack") {
        ws.off("message", onAck);
        resolve();
      }
    });
  });
  return ws;
}

function parseToolPayload(frame: RpcFrame): { isError: boolean; data: Record<string, unknown> } {
  const res = frame.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  return {
    isError: Boolean(res.isError),
    data: JSON.parse(res.content[0]!.text) as Record<string, unknown>,
  };
}

describe("@gemini-web-bridge/mcp stdio server", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("handles initialize, ping, tools, progress, cancellation, sessions, errors, and allowed roots", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-mcp-test-"));
    const allowedDir = path.join(tmpDir, "allowed");
    const blockedDir = path.join(tmpDir, "blocked");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(blockedDir, { recursive: true });
    const allowedFile = path.join(allowedDir, "ok.ts");
    const dotDotFile = path.join(allowedDir, "..notes.txt");
    const blockedFile = path.join(blockedDir, "secret.txt");
    fs.writeFileSync(allowedFile, "export const v = 1;\n", "utf8");
    fs.writeFileSync(dotDotFile, "allowed dotdot name\n", "utf8");
    fs.writeFileSync(blockedFile, "nope\n", "utf8");

    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
    });
    const addr = await bridge.start();
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    const mcp = new StdioMcpHarness({
      GEMINI_BRIDGE_HOME: tmpDir,
      GEMINI_BRIDGE_URL: addr.url,
      GEMINI_BRIDGE_AUTO_START: "0",
      GEMINI_BRIDGE_ALLOWED_ROOTS: allowedDir,
    });

    cleanups.push(async () => {
      await mcp.close();
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let cancelledId: string | null = null;
    let slowStartedResolve!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      slowStartedResolve = resolve;
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "list_models") {
        ws.send(
          JSON.stringify({
            type: "models_result",
            requestId: msg.requestId,
            result: {
              currentModel: "Neon",
              models: [{ name: "Neon", description: "Reasoning", selected: true, disabled: false }],
            },
          }),
        );
        return;
      }
      if (msg.type === "check_ui") {
        ws.send(
          JSON.stringify({
            type: "ui_check_result",
            requestId: msg.requestId,
            result: {
              ok: true,
              url: "https://gemini.google.com/app",
              conversationId: null,
              authRequired: false,
              challengeRequired: false,
              rateLimited: null,
              selectors: [{ key: "composer", matched: true, matchedSelector: "div", count: 1 }],
              selectorsVersion: "test",
            },
          }),
        );
        return;
      }
      if (msg.type === "cancel_prompt") {
        cancelledId = msg.requestId;
        return;
      }
      if (msg.type === "run_prompt") {
        const { requestId, prompt, mode, conversationId, model, thinkingLevel } = msg.payload;
        if (prompt === "auth-err") {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "AUTH_REQUIRED", message: "Sign in required" },
            }),
          );
          return;
        }
        if (prompt === "slow-cancel") {
          slowStartedResolve();
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId,
              delta: "Working...",
              markdown: "Working...",
              text: "Working...",
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: "prompt_chunk",
            requestId,
            delta: "Chunk 1",
            markdown: "Chunk 1",
            text: "Chunk 1",
          }),
        );
        const longSuffix = "x".repeat(250);
        ws.send(
          JSON.stringify({
            type: "prompt_result",
            payload: {
              requestId,
              markdown: `Reply (${mode}:${conversationId ?? "none"}:${model ?? "def"}:${thinkingLevel ?? "def"})\n\n\`\`\`ts\nexport const answer = 42;\n\`\`\`\n\n${longSuffix}`,
              text: "Reply",
              codeBlocks: [{ language: "ts", code: "export const answer = 42;" }],
              conversationId: conversationId ?? "conv-mcp-1",
              mode,
              model: model ?? "Neon",
              thinkingLevel: thinkingLevel ?? null,
              timing: { firstTokenMs: 12, generationMs: 25 },
            },
          }),
        );
      }
    });

    // initialize + initialized + ping + tools/list
    const initRes = await mcp.request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.1" },
    });
    assert.equal(initRes.result?.protocolVersion, "2025-03-26");
    mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const pingRes = await mcp.request(2, "ping");
    assert.deepEqual(pingRes.result, {});

    const listRes = await mcp.request(3, "tools/list");
    const toolNames = ((listRes.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    assert.deepEqual(toolNames, [
      "gemini_prompt",
      "gemini_status",
      "gemini_list_models",
      "gemini_sessions",
    ]);

    // status + checkUi + list_models
    const statusRes = parseToolPayload(
      await mcp.request(4, "tools/call", {
        name: "gemini_status",
        arguments: { checkUi: true },
      }),
    );
    assert.equal(statusRes.isError, false);
    assert.equal((statusRes.data.status as { extensionConnected: boolean }).extensionConnected, true);
    assert.equal((statusRes.data.uiCheck as { ok: boolean }).ok, true);

    const modelsRes = parseToolPayload(
      await mcp.request(5, "tools/call", {
        name: "gemini_list_models",
        arguments: {},
      }),
    );
    assert.equal(modelsRes.isError, false);
    assert.equal(modelsRes.data.currentModel, "Neon");

    // prompt with allowed file, session, progressToken, and maxResponseChars
    const promptFrame = await mcp.request(6, "tools/call", {
      name: "gemini_prompt",
      arguments: {
        prompt: "Review ok.ts",
        files: [allowedFile],
        session: "agent-s",
        model: "Neon",
        thinkingLevel: "high",
        maxResponseChars: 120,
      },
      _meta: { progressToken: "prog-1" },
    });
    const promptPayload = parseToolPayload(promptFrame);
    assert.equal(promptPayload.isError, false);
    assert.equal(promptPayload.data.conversationId, "conv-mcp-1");
    assert.equal(promptPayload.data.truncated, true);
    assert.equal(promptPayload.data.codeBlocksOmitted, true);
    assert.equal(promptPayload.data.codeBlockCount, 1);
    assert.ok(!("codeBlocks" in promptPayload.data));
    assert.ok(!("text" in promptPayload.data));
    assert.ok(
      mcp.frames.some(
        (f) => f.method === "notifications/progress" && f.params?.progressToken === "prog-1",
      ),
    );

    // follow-up in same session with codeOnly omits duplicate codeBlocks array
    const codePayload = parseToolPayload(
      await mcp.request(7, "tools/call", {
        name: "gemini_prompt",
        arguments: { prompt: "Code only", session: "agent-s", codeOnly: true },
      }),
    );
    assert.equal(codePayload.isError, false);
    assert.equal(codePayload.data.code, "export const answer = 42;");
    assert.equal(codePayload.data.codeBlockCount, 1);
    assert.ok(!("codeBlocks" in codePayload.data));
    assert.equal(codePayload.data.mode, "reuse");

    // gemini_sessions CRUD
    const sessList = parseToolPayload(
      await mcp.request(8, "tools/call", {
        name: "gemini_sessions",
        arguments: { action: "list" },
      }),
    );
    assert.equal((sessList.data.sessions as Array<{ name: string; turns: number }>)[0]?.turns, 2);

    const sessDel = parseToolPayload(
      await mcp.request(9, "tools/call", {
        name: "gemini_sessions",
        arguments: { action: "delete", name: "agent-s" },
      }),
    );
    assert.equal(sessDel.data.deleted, true);

    // GEMINI_BRIDGE_ALLOWED_ROOTS blocks outside paths but permits names starting with ".." inside root
    const dotDotPayload = parseToolPayload(
      await mcp.request("dotdot", "tools/call", {
        name: "gemini_prompt",
        arguments: { prompt: "Read dotdot", files: [dotDotFile] },
      }),
    );
    assert.equal(dotDotPayload.isError, false);

    const blockedPayload = parseToolPayload(
      await mcp.request(10, "tools/call", {
        name: "gemini_prompt",
        arguments: { prompt: "Read secret", files: [blockedFile] },
      }),
    );
    assert.equal(blockedPayload.isError, true);
    assert.equal((blockedPayload.data.error as { code: string }).code, "INVALID_REQUEST");

    // AUTH_REQUIRED returns structured retryable=false, requiresHumanAction=true
    const authPayload = parseToolPayload(
      await mcp.request(11, "tools/call", {
        name: "gemini_prompt",
        arguments: { prompt: "auth-err" },
      }),
    );
    assert.equal(authPayload.isError, true);
    const authErr = authPayload.data.error as {
      code: string;
      retryable: boolean;
      requiresHumanAction: boolean;
    };
    assert.equal(authErr.code, "AUTH_REQUIRED");
    assert.equal(authErr.retryable, false);
    assert.equal(authErr.requiresHumanAction, true);

    // notifications/cancelled aborts in-flight prompt and triggers cancel_prompt on extension
    mcp.send({
      jsonrpc: "2.0",
      id: "cancel-me",
      method: "tools/call",
      params: { name: "gemini_prompt", arguments: { prompt: "slow-cancel" } },
    });
    await slowStarted;
    mcp.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "cancel-me", reason: "user stopped" },
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(cancelledId !== null);

    // Still responsive after cancellation
    const finalPing = await mcp.request(12, "ping");
    assert.deepEqual(finalPing.result, {});

    const exitCode = await mcp.close();
    assert.equal(exitCode, 0);
  });
});
