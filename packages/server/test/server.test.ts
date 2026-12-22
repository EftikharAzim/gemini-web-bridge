import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PROTOCOL_VERSION } from "@gemini-web-bridge/shared";
import type {
  BridgeStatus,
  ErrorResponse,
  ModelsResult,
  PromptResult,
  PromptStreamEvent,
  ServerToExtensionMessage,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
import { WebSocket } from "ws";
import { createBridgeServer } from "../src/http-server.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectMockExtension(
  wsUrl: string,
  token: string,
  origin = "chrome-extension://test-extension-id",
): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, { headers: { Origin: origin } });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      token,
      extensionVersion: "0.1.0-test",
    }),
  );
  await new Promise<void>((resolve, reject) => {
    const onMsg = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "hello_ack") {
        ws.off("message", onMsg);
        resolve();
      }
    };
    ws.on("message", onMsg);
    ws.once("close", (code, reason) =>
      reject(new Error(`Closed before hello_ack: ${code} ${reason.toString()}`)),
    );
  });
  return ws;
}

describe("bridge server integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setup() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-server-test-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      diagnosticsDir: path.join(tmpDir, "diagnostics"),
    });
    const addr = await bridge.start();
    cleanups.push(async () => {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return {
      tmpDir,
      bridge,
      url: addr.url,
      wsUrl: `ws://${addr.host}:${addr.port}/ws`,
      token: bridge.token,
    };
  }

  it("enforces Bearer auth, WS Origin check, WS token check, and disconnected 503", async () => {
    const { url, wsUrl, token } = await setup();

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200);

    const noAuth = await fetch(`${url}/v1/status`);
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${url}/v1/status`, {
      headers: { Authorization: "Bearer wrong" },
    });
    assert.equal(badAuth.status, 401);

    // Reject web origins to prevent CSWSH.
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { Origin: "https://evil.example" } });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        ws.once("error", reject);
      }),
      /HTTP 403/,
    );

    // Reject wrong token on hello handshake with close code 4001.
    const badWs = new WebSocket(wsUrl, {
      headers: { Origin: "chrome-extension://test-id" },
    });
    const closeCode = await new Promise<number>((resolve) => {
      badWs.once("open", () => {
        badWs.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            token: "wrong-token",
            extensionVersion: "0.1.0",
          }),
        );
      });
      badWs.once("close", (code) => resolve(code));
    });
    assert.equal(closeCode, 4001);

    // No extension connected -> 503 EXTENSION_DISCONNECTED.
    const promptRes = await fetch(`${url}/v1/prompt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "Hello" }),
    });
    assert.equal(promptRes.status, 503);
    const errBody = (await promptRes.json()) as ErrorResponse;
    assert.equal(errBody.error.code, "EXTENSION_DISCONNECTED");
  });

  it("serializes concurrent prompts FIFO, supports reuse/conversationId, and saves diagnostics", async () => {
    const { url, wsUrl, token, bridge } = await setup();
    const ws = await connectMockExtension(wsUrl, token);
    cleanups.push(() => ws.close());

    const timeline: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        const { requestId, prompt, mode, conversationId } = msg.payload;
        if (prompt === "trigger-selector-error") {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "SELECTOR_BROKEN", message: "Composer missing" },
              diagnostic: {
                capturedAt: new Date().toISOString(),
                url: "https://gemini.google.com/app",
                reason: "test",
                selectors: { composer: null },
                htmlExcerpt: "<main></main>",
              },
            }),
          );
          return;
        }

        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        timeline.push(`start:${prompt}`);
        setTimeout(() => {
          timeline.push(`end:${prompt}`);
          activeCount -= 1;
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: `Reply to ${prompt} (${mode}:${conversationId ?? "auto"})`,
                text: `Reply to ${prompt}`,
                codeBlocks: [],
                conversationId: conversationId ?? "conv-new-1",
                mode,
                timing: { firstTokenMs: 15, generationMs: 80 },
              },
            }),
          );
        }, 80);
      } else if (msg.type === "check_ui") {
        const result: UiCheckResult = {
          ok: true,
          url: "https://gemini.google.com/app",
          conversationId: null,
          authRequired: false,
          challengeRequired: false,
          rateLimited: null,
          selectors: [{ key: "composer", matched: true, matchedSelector: "div", count: 1 }],
          selectorsVersion: "test",
          ...(msg.inspectMenu
            ? {
                diagnostic: {
                  capturedAt: new Date().toISOString(),
                  url: "https://gemini.google.com/app",
                  reason: "ui-check-menu-inspection",
                  selectors: { modelSwitcherButton: "button" },
                  htmlExcerpt: "<!-- cdk-overlay-container --><div>menu</div>",
                },
              }
            : {}),
        };
        ws.send(
          JSON.stringify({ type: "ui_check_result", requestId: msg.requestId, result }),
        );
      }
    });

    const statusRes = await fetch(`${url}/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const status = (await statusRes.json()) as BridgeStatus;
    assert.equal(status.extensionConnected, true);
    assert.equal(status.extensionVersion, "0.1.0-test");

    const p1 = fetch(`${url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "first", mode: "new" }),
    }).then((r) => r.json() as Promise<PromptResult>);

    const p2 = fetch(`${url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "second", conversationId: "conv-42" }),
    }).then((r) => r.json() as Promise<PromptResult>);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(timeline, ["start:first", "end:first", "start:second", "end:second"]);
    assert.equal(r1.conversationId, "conv-new-1");
    assert.equal(r2.mode, "reuse");
    assert.equal(r2.conversationId, "conv-42");
    assert.ok(r2.timing.queueWaitMs >= 50);

    // Trigger SELECTOR_BROKEN and verify diagnostic JSON file is written.
    const errRes = await fetch(`${url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "trigger-selector-error" }),
    });
    assert.equal(errRes.status, 502);
    const errBody = (await errRes.json()) as ErrorResponse;
    assert.equal(errBody.error.code, "SELECTOR_BROKEN");
    assert.ok(errBody.error.diagnosticPath);
    assert.ok(errBody.error.diagnosticPath.startsWith(bridge.diagnosticsDir));
    assert.equal(fs.existsSync(errBody.error.diagnosticPath), true);

    const doctorRes = await fetch(`${url}/v1/check-ui`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(doctorRes.status, 200);
    const doctor = (await doctorRes.json()) as UiCheckResult;
    assert.equal(doctor.ok, true);

    const doctorMenuRes = await fetch(`${url}/v1/check-ui?menu=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(doctorMenuRes.status, 200);
    const doctorMenu = (await doctorMenuRes.json()) as UiCheckResult;
    assert.equal(doctorMenu.ok, true);
    assert.ok(doctorMenu.diagnosticPath);
    assert.equal(fs.existsSync(doctorMenu.diagnosticPath), true);
  });

  it("sends cancel_prompt when caller disconnects mid-request", async () => {
    const { url, wsUrl, token } = await setup();
    const ws = await connectMockExtension(wsUrl, token);
    cleanups.push(() => ws.close());

    let cancelledRequestId: string | null = null;
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        startedResolve?.();
      } else if (msg.type === "cancel_prompt") {
        cancelledRequestId = msg.requestId;
      }
    });

    const controller = new AbortController();
    const fetchPromise = fetch(`${url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "slow-prompt" }),
      signal: controller.signal,
    }).catch(() => undefined);

    await started;
    controller.abort();
    await fetchPromise;
    await delay(100);

    assert.ok(cancelledRequestId !== null);
  });

  it("streams NDJSON deltas, lists models, passes requested model, and supports shutdown", async () => {
    let shutdownCalled = false;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-server-stream-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      onShutdownRequested: () => {
        shutdownCalled = true;
      },
    });
    const addr = await bridge.start();
    cleanups.push(async () => {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const ws = await connectMockExtension(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(() => ws.close());

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "list_models") {
        const result: ModelsResult = {
          currentModel: "2.5 Flash",
          models: [
            { name: "2.5 Flash", description: "Fast", selected: true, disabled: false },
            { name: "2.5 Pro", description: "Smart", selected: false, disabled: false },
          ],
        };
        ws.send(JSON.stringify({ type: "models_result", requestId: msg.requestId, result }));
        return;
      }
      if (msg.type === "run_prompt") {
        const { requestId, model, thinkingLevel, stream } = msg.payload;
        assert.equal(stream, true);
        assert.equal(model, "2.5 Pro");
        assert.equal(thinkingLevel, "high");
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId,
              delta: "Hel",
              markdown: "Hel",
              text: "Hel",
            }),
          );
        }, 20);
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId,
              delta: "lo",
              markdown: "Hello",
              text: "Hello",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Hello world",
                text: "Hello world",
                codeBlocks: [],
                conversationId: "conv-stream",
                mode: "new",
                model: "2.5 Pro",
                thinkingLevel: "high",
                timing: { firstTokenMs: 20, generationMs: 60 },
              },
            }),
          );
        }, 50);
      }
    });

    const modelsRes = await fetch(`${addr.url}/v1/models`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(modelsRes.status, 200);
    const models = (await modelsRes.json()) as ModelsResult;
    assert.equal(models.models.length, 2);

    const streamRes = await fetch(`${addr.url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Stream me",
        model: "2.5 Pro",
        thinkingLevel: "high",
        stream: true,
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type") ?? "", /application\/x-ndjson/);
    const bodyText = await streamRes.text();
    const events = bodyText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as PromptStreamEvent);

    assert.ok(events.some((e) => e.type === "status" && e.phase === "streaming"));
    assert.ok(events.some((e) => e.type === "delta" && e.markdown === "Hel"));
    assert.ok(events.some((e) => e.type === "delta" && e.markdown === "Hello"));
    const finalEvent = events[events.length - 1];
    assert.equal(finalEvent?.type, "result");
    if (finalEvent?.type === "result") {
      assert.equal(finalEvent.result.model, "2.5 Pro");
      assert.equal(finalEvent.result.thinkingLevel, "high");
      assert.equal(finalEvent.result.markdown, "Hello world");
    }

    const shutdownRes = await fetch(`${addr.url}/v1/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(shutdownRes.status, 200);
    await delay(60);
    assert.equal(shutdownCalled, true);
  });

  it("formats IPv6 ::1 bind URLs with brackets, rejects malformed check-ui JSON, and survives diagnostic write errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-server-edge-"));
    // Point diagnosticsDir at an existing regular file so mkdirSync throws during diagnostic persistence.
    const blockedDiagPath = path.join(tmpDir, "blocked-diagnostics");
    fs.writeFileSync(blockedDiagPath, "not-a-directory", "utf8");

    const ipv6Bridge = createBridgeServer({
      host: "::1",
      port: 0,
      homeDir: tmpDir,
      diagnosticsDir: blockedDiagPath,
    });
    const addr = await ipv6Bridge.start();
    cleanups.push(async () => {
      await ipv6Bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    assert.match(addr.url, /^http:\/\/\[::1\]:\d+$/);
    const healthRes = await fetch(`${addr.url}/health`);
    assert.equal(healthRes.status, 200);

    const ws = await connectMockExtension(`ws://[::1]:${addr.port}/ws`, ipv6Bridge.token);
    cleanups.push(() => ws.close());

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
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
              selectors: [],
              selectorsVersion: "test",
            },
          }),
        );
      } else if (msg.type === "run_prompt") {
        ws.send(
          JSON.stringify({
            type: "prompt_error",
            requestId: msg.payload.requestId,
            error: { code: "SELECTOR_BROKEN", message: "Broken selector" },
            diagnostic: {
              capturedAt: new Date().toISOString(),
              url: "https://gemini.google.com/app",
              reason: "test",
              selectors: {},
              htmlExcerpt: "<main></main>",
            },
          }),
        );
      }
    });

    // Empty body with application/json header is allowed on /v1/check-ui, but malformed JSON must 400.
    const emptyCheck = await fetch(`${addr.url}/v1/check-ui`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ipv6Bridge.token}`,
        "Content-Type": "application/json",
      },
      body: "",
    });
    assert.equal(emptyCheck.status, 200);

    const badJsonCheck = await fetch(`${addr.url}/v1/check-ui`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ipv6Bridge.token}`,
        "Content-Type": "application/json",
      },
      body: "{bad-json",
    });
    assert.equal(badJsonCheck.status, 400);

    // Unwritable diagnosticsDir must not crash ws handler or leave HTTP request hanging.
    const diagErrRes = await fetch(`${addr.url}/v1/prompt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ipv6Bridge.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "trigger-diag-write-failure" }),
    });
    assert.equal(diagErrRes.status, 502);
    const diagErrBody = (await diagErrRes.json()) as ErrorResponse;
    assert.equal(diagErrBody.error.code, "SELECTOR_BROKEN");
  });

  it("serializes /v1/models and /v1/check-ui behind active prompts and enforces queue bounds and timeouts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-server-queue-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      maxQueueLength: 1,
      queueTimeoutMs: 120,
    });
    const addr = await bridge.start();
    const ws = await connectMockExtension(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(async () => {
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const events: string[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        events.push(`prompt:start:${msg.payload.prompt}`);
        const holdMs = msg.payload.prompt === "hold-long" ? 260 : 90;
        setTimeout(() => {
          events.push(`prompt:end:${msg.payload.prompt}`);
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId: msg.payload.requestId,
                markdown: "ok",
                text: "ok",
                codeBlocks: [],
                conversationId: "conv-q",
                mode: msg.payload.mode,
                timing: { firstTokenMs: 10, generationMs: holdMs },
              },
            }),
          );
        }, holdMs);
      } else if (msg.type === "list_models") {
        events.push("models:start");
        ws.send(
          JSON.stringify({
            type: "models_result",
            requestId: msg.requestId,
            result: { currentModel: "Neon", models: [] },
          }),
        );
      } else if (msg.type === "check_ui") {
        events.push("check_ui:start");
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
              selectors: [],
              selectorsVersion: "test",
            },
          }),
        );
      }
    });

    // 1. /v1/models waits behind active prompt instead of mutating the active tab concurrently.
    const promptReq = fetch(`${addr.url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "short" }),
    });
    await delay(15);
    const modelsReq = fetch(`${addr.url}/v1/models`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    const [promptRes, modelsRes] = await Promise.all([promptReq, modelsReq]);
    assert.equal(promptRes.status, 200);
    assert.equal(modelsRes.status, 200);
    assert.deepEqual(events, ["prompt:start:short", "prompt:end:short", "models:start"]);

    // 2. Active prompt holds queue for 260ms while maxQueueLength=1 and queueTimeoutMs=120ms.
    events.length = 0;
    const holdReq = fetch(`${addr.url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hold-long" }),
    });
    await delay(15);
    const queuedCheckUiReq = fetch(`${addr.url}/v1/check-ui`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    await delay(15);
    // Queue is full (1 pending check-ui) -> immediate 429 RATE_LIMITED.
    const overflowRes = await fetch(`${addr.url}/v1/models`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(overflowRes.status, 429);
    const overflowBody = (await overflowRes.json()) as ErrorResponse;
    assert.equal(overflowBody.error.code, "RATE_LIMITED");
    assert.equal(overflowBody.error.retryable, true);

    // Queued check-ui exceeds queueTimeoutMs=120ms -> 408 FIRST_TOKEN_TIMEOUT.
    const timedOutCheckUiRes = await queuedCheckUiReq;
    assert.equal(timedOutCheckUiRes.status, 408);
    const timeoutBody = (await timedOutCheckUiRes.json()) as ErrorResponse;
    assert.equal(timeoutBody.error.code, "FIRST_TOKEN_TIMEOUT");
    assert.equal(timeoutBody.error.retryable, true);

    const holdRes = await holdReq;
    assert.equal(holdRes.status, 200);
    assert.ok(!events.includes("check_ui:start"));
  });

  it("returns 400 on malformed HTTP and WS request targets without crashing the server", async () => {
    const { url } = await setup();
    const port = Number(new URL(url).port);

    const rawHttp = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write("GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(c));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
    });
    assert.match(rawHttp, /^HTTP\/1\.1 400 /);

    const rawWs = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          "GET http://[ HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(c));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
    });
    assert.match(rawWs, /^HTTP\/1\.1 400 /);

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 200);
  });
});
