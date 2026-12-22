import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createBridgeServer } from "@gemini-web-bridge/server";
import { PROTOCOL_VERSION } from "@gemini-web-bridge/shared";
import type { PromptStreamEvent, ServerToExtensionMessage } from "@gemini-web-bridge/shared";
import { WebSocket } from "ws";
import { createClient, getSession, startDaemon, stopDaemon } from "../src/index.js";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Could not obtain free port"));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function connectMockExt(wsUrl: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://client-test" } });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      token,
      extensionVersion: "0.1.0-sdk-test",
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

describe("@gemini-web-bridge/client SDK", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("supports prompt, promptStream, files, named sessions, listModels, and shutdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-client-test-"));
    const sampleFile = path.join(tmpDir, "notes.py");
    fs.writeFileSync(sampleFile, "print('hello')\n", "utf8");

    let shutdownHit = false;
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      onShutdownRequested: () => {
        shutdownHit = true;
      },
    });
    const addr = await bridge.start();
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(async () => {
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const seenPrompts: Array<{
      prompt: string;
      mode: string;
      conversationId?: string;
      model?: string;
      thinkingLevel?: string;
    }> = [];

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "list_models") {
        ws.send(
          JSON.stringify({
            type: "models_result",
            requestId: msg.requestId,
            result: {
              currentModel: "Flash",
              models: [{ name: "Flash", description: "Fast", selected: true, disabled: false }],
            },
          }),
        );
        return;
      }
      if (msg.type === "run_prompt") {
        seenPrompts.push({
          prompt: msg.payload.prompt,
          mode: msg.payload.mode,
          conversationId: msg.payload.conversationId,
          model: msg.payload.model,
          thinkingLevel: msg.payload.thinkingLevel,
        });
        if (msg.payload.stream) {
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId: msg.payload.requestId,
              delta: "Part 1",
              markdown: "Part 1",
              text: "Part 1",
            }),
          );
        }
        ws.send(
          JSON.stringify({
            type: "prompt_result",
            payload: {
              requestId: msg.payload.requestId,
              markdown: "Part 1 + Part 2",
              text: "Part 1 + Part 2",
              codeBlocks: [{ language: "py", code: "x = 1" }],
              conversationId: msg.payload.conversationId ?? "conv-sdk-1",
              mode: msg.payload.mode,
              model: msg.payload.model ?? "Flash",
              thinkingLevel: msg.payload.thinkingLevel ?? null,
              timing: { firstTokenMs: 5, generationMs: 10 },
            },
          }),
        );
      }
    });

    const client = createClient({ url: addr.url, homeDir: tmpDir });
    const models = await client.listModels();
    assert.equal(models.currentModel, "Flash");

    const r1 = await client.prompt({
      prompt: "Explain",
      files: [sampleFile],
      session: "work",
      model: "Flash",
      thinkingLevel: "high",
    });
    assert.equal(r1.conversationId, "conv-sdk-1");
    assert.equal(r1.thinkingLevel, "high");
    assert.equal(seenPrompts[0]?.thinkingLevel, "high");
    assert.ok(seenPrompts[0]?.prompt.includes("```python\nprint('hello')\n```"));
    assert.equal(getSession("work", { homeDir: tmpDir })?.turns, 1);
    assert.equal(getSession("work", { homeDir: tmpDir })?.thinkingLevel, "high");

    const events: PromptStreamEvent[] = [];
    const gen = client.promptStream({ prompt: "Continue", session: "work" });
    let step = await gen.next();
    while (!step.done) {
      events.push(step.value);
      step = await gen.next();
    }
    const r2 = step.value;
    assert.equal(seenPrompts[1]?.mode, "reuse");
    assert.equal(seenPrompts[1]?.conversationId, "conv-sdk-1");
    assert.ok(events.some((e) => e.type === "delta" && e.markdown === "Part 1"));
    assert.equal(r2.markdown, "Part 1 + Part 2");
    assert.equal(getSession("work", { homeDir: tmpDir })?.turns, 2);

    const shut = await client.shutdown();
    assert.equal(shut.ok, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(shutdownHit, true);
  });

  it("cancels underlying HTTP stream and triggers cancel_prompt when consumer breaks out of promptStream early", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-client-cancel-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
    });
    const addr = await bridge.start();
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(async () => {
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let cancelledId: string | null = null;
    let resolveCancelled!: () => void;
    const cancelledPromise = new Promise<void>((resolve) => {
      resolveCancelled = resolve;
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        // Send one chunk and keep generation open until cancelled.
        ws.send(
          JSON.stringify({
            type: "prompt_chunk",
            requestId: msg.payload.requestId,
            delta: "First chunk",
            markdown: "First chunk",
            text: "First chunk",
          }),
        );
      } else if (msg.type === "cancel_prompt") {
        cancelledId = msg.requestId;
        resolveCancelled();
      }
    });

    const client = createClient({ url: addr.url, homeDir: tmpDir });
    for await (const event of client.promptStream("Long generation")) {
      if (event.type === "delta") {
        break;
      }
    }

    await Promise.race([
      cancelledPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for cancel_prompt on early stream break")), 1_000),
      ),
    ]);
    assert.ok(cancelledId !== null);
  });

  it("coalesces concurrent startDaemon calls onto a single daemon process and stops cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-client-daemon-"));
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    try {
      const [a, b] = await Promise.all([
        startDaemon({ host: "127.0.0.1", port, homeDir: tmpDir, waitForExtensionMs: 0 }),
        startDaemon({ host: "127.0.0.1", port, homeDir: tmpDir, waitForExtensionMs: 0 }),
      ]);
      const startedCount = [a, b].filter((res) => res.started).length;
      const alreadyCount = [a, b].filter((res) => res.alreadyRunning).length;
      assert.equal(startedCount, 1);
      assert.equal(alreadyCount, 1);
      assert.equal(a.pid, b.pid);

      const stopped = await stopDaemon({ url, homeDir: tmpDir });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.method, "http");
    } finally {
      await stopDaemon({ url, homeDir: tmpDir }).catch(() => undefined);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
