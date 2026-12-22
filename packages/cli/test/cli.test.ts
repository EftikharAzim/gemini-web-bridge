import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "@gemini-web-bridge/server";
import { PROTOCOL_VERSION } from "@gemini-web-bridge/shared";
import type { PromptResult, ServerToExtensionMessage } from "@gemini-web-bridge/shared";
import { WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, "../src/index.js");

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

function runCliProc(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

async function connectMockExt(wsUrl: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, {
    headers: { Origin: "chrome-extension://cli-test-ext" },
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
      extensionVersion: "0.1.0-cli-test",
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

describe("gemini-web CLI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-cli-test-"));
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
      env: {
        GEMINI_BRIDGE_HOME: tmpDir,
        GEMINI_BRIDGE_URL: addr.url,
        GEMINI_BRIDGE_AUTO_START: "0",
      },
      wsUrl: `ws://${addr.host}:${addr.port}/ws`,
      token: bridge.token,
    };
  }

  it("prints token and returns exit code 10 when extension is disconnected", async () => {
    const { env, token } = await setup();

    const tokRes = await runCliProc(["token"], { env });
    assert.equal(tokRes.code, 0);
    assert.equal(tokRes.stdout.trim(), token);

    const statusRes = await runCliProc(["status"], { env });
    assert.equal(statusRes.code, 10);
    assert.ok(statusRes.stdout.includes("Disconnected"));

    const promptRes = await runCliProc(["--no-auto-start", "Hello"], { env });
    assert.equal(promptRes.code, 10);
    assert.ok(promptRes.stderr.includes("EXTENSION_DISCONNECTED"));
  });

  it("supports piping, files, models, streaming, code/UTF-8 file output, sessions, chat, and error codes", async () => {
    const { tmpDir, env, wsUrl, token } = await setup();
    const ws = await connectMockExt(wsUrl, token);
    cleanups.push(() => ws.close());

    const srcFile = path.join(tmpDir, "helper.ts");
    fs.writeFileSync(srcFile, "export const greet = () => 'hi';\n", "utf8");
    const outFile = path.join(tmpDir, "out", "reply.md");
    const codeFile = path.join(tmpDir, "out", "snippet.ts");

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
              conversationId: "conv-doc",
              authRequired: false,
              challengeRequired: false,
              rateLimited: null,
              selectors: [{ key: "composer", matched: true, matchedSelector: "textarea", count: 1 }],
              selectorsVersion: "test-v2",
            },
          }),
        );
        return;
      }
      if (msg.type === "list_models") {
        ws.send(
          JSON.stringify({
            type: "models_result",
            requestId: msg.requestId,
            result: {
              currentModel: "Neon",
              models: [
                { name: "Auto", description: "Adapts to your needs", selected: false, disabled: false },
                { name: "Neon", description: "Deeper analysis", selected: true, disabled: false },
              ],
              currentThinkingLevel: "medium",
              thinkingLevels: [
                { level: "low", label: "Low", selected: false, disabled: false },
                { level: "medium", label: "Medium", selected: true, disabled: false },
                { level: "high", label: "High", selected: false, disabled: false },
              ],
            },
          }),
        );
        return;
      }
      if (msg.type === "run_prompt") {
        const { requestId, prompt, mode, conversationId, model, thinkingLevel, stream } =
          msg.payload;
        if (prompt === "auth-err") {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "AUTH_REQUIRED", message: "Please sign in" },
            }),
          );
          return;
        }
        if (prompt === "selector-err") {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "SELECTOR_BROKEN", message: "Send button missing" },
            }),
          );
          return;
        }
        if (prompt === "model-err") {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "MODEL_NOT_FOUND", message: "Model not found" },
            }),
          );
          return;
        }
        if (stream) {
          if (prompt === "stream-code-block") {
            ws.send(
              JSON.stringify({
                type: "prompt_chunk",
                requestId,
                delta: "Here:\n\n```ts\nconst a = 1;\n```",
                markdown: "Here:\n\n```ts\nconst a = 1;\n```",
                text: "Here:\n\nconst a = 1;",
              }),
            );
            ws.send(
              JSON.stringify({
                type: "prompt_chunk",
                requestId,
                delta: "",
                markdown: "Here:\n\n```ts\nconst a = 1;\nconst b = 2;\n```",
                text: "Here:\n\nconst a = 1;\nconst b = 2;",
              }),
            );
            const finalCodeMd = "Here:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n**Done**";
            ws.send(
              JSON.stringify({
                type: "prompt_result",
                payload: {
                  requestId,
                  markdown: finalCodeMd,
                  text: "Here:\n\nconst a = 1;\nconst b = 2;\n\nDone",
                  codeBlocks: [{ language: "ts", code: "const a = 1;\nconst b = 2;" }],
                  conversationId: "conv-stream-code",
                  mode,
                  model: "Neon",
                  thinkingLevel: null,
                  timing: { firstTokenMs: 10, generationMs: 30 },
                },
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId,
              delta: "Stream ",
              markdown: "Stream ",
              text: "Stream ",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "prompt_chunk",
              requestId,
              delta: "done",
              markdown: "Stream done",
              text: "Stream done",
            }),
          );
        }
        const replyMd = `**Echo—UTF8**: ${prompt.slice(0, 60)} (${mode}:${conversationId ?? "none"}:${model ?? "def"}:${thinkingLevel ?? "def"})\n\n\`\`\`ts\nexport const answer = 42;\n\`\`\``;
        ws.send(
          JSON.stringify({
            type: "prompt_result",
            payload: {
              requestId,
              markdown: replyMd,
              text: `Echo—UTF8: ${prompt.slice(0, 60)} (${mode}:${conversationId ?? "none"}:${model ?? "def"}:${thinkingLevel ?? "def"})`,
              codeBlocks: [{ language: "ts", code: "export const answer = 42;" }],
              conversationId: conversationId ?? "conv-99",
              mode,
              model: model ?? "Neon",
              thinkingLevel: thinkingLevel ?? null,
              timing: { firstTokenMs: 10, generationMs: 40 },
            },
          }),
        );
      }
    });

    // Stdin + instruction combining + --file attachment
    const comboRes = await runCliProc(["Review", "--file", srcFile, "-f", "json"], {
      env,
      stdin: "diff --git a/a b/a\n+line\n",
    });
    assert.equal(comboRes.code, 0);
    const comboParsed = JSON.parse(comboRes.stdout) as PromptResult;
    assert.ok(comboParsed.markdown.includes("Review"));

    // Models command (text + json including thinking levels)
    const modelsRes = await runCliProc(["models", "-f", "json"], { env });
    assert.equal(modelsRes.code, 0);
    assert.equal(JSON.parse(modelsRes.stdout).models.length, 2);
    assert.equal(JSON.parse(modelsRes.stdout).currentThinkingLevel, "medium");

    const modelsTextRes = await runCliProc(["models"], { env });
    assert.equal(modelsTextRes.code, 0);
    assert.ok(modelsTextRes.stdout.includes("Current thinking level: medium"));

    // Named session persistence across calls + --thinking flag validation
    const s1 = await runCliProc(["-s", "alpha", "-m", "2.5 Pro", "-t", "high", "Start"], { env });
    assert.equal(s1.code, 0);
    assert.ok(s1.stdout.includes("(new:none:2.5 Pro:high)"));

    const s2 = await runCliProc(["-s", "alpha", "Follow-up"], { env });
    assert.equal(s2.code, 0);
    assert.ok(s2.stdout.includes("(reuse:conv-99:def:def)"));

    const badThinking = await runCliProc(["-t", "turbo", "Bad"], { env });
    assert.equal(badThinking.code, 2);

    const listRes = await runCliProc(["sessions", "list", "-f", "json"], { env });
    assert.equal(listRes.code, 0);
    const sessions = JSON.parse(listRes.stdout) as Array<{ name: string; turns: number }>;
    assert.equal(sessions[0]?.name, "alpha");
    assert.equal(sessions[0]?.turns, 2);

    const rmRes = await runCliProc(["sessions", "rm", "alpha"], { env });
    assert.equal(rmRes.code, 0);

    // Direct UTF-8 file output + --code extraction
    const fileOutRes = await runCliProc(["-o", outFile, "Hello"], { env });
    assert.equal(fileOutRes.code, 0);
    assert.ok(fs.readFileSync(outFile, "utf8").includes("Echo—UTF8"));

    const codeOutRes = await runCliProc(["--code", "-o", codeFile, "Code please"], { env });
    assert.equal(codeOutRes.code, 0);
    assert.equal(fs.readFileSync(codeFile, "utf8").trim(), "export const answer = 42;");

    // Named session + explicit --reuse-chat on an unsaved session must preserve reuse mode
    const adoptRes = await runCliProc(["-s", "adopted", "-r", "Adopt current tab"], { env });
    assert.equal(adoptRes.code, 0);
    assert.ok(adoptRes.stdout.includes("(reuse:none:def:def)"), adoptRes.stdout);

    // Streaming mode (plain + multi-chunk code block + -f json -o suppression)
    const streamRes = await runCliProc(["--stream", "Stream me"], { env });
    assert.equal(streamRes.code, 0);
    assert.ok(streamRes.stdout.includes("Stream done"));

    const streamCodeRes = await runCliProc(["--stream", "stream-code-block"], { env });
    assert.equal(streamCodeRes.code, 0);
    assert.equal(
      streamCodeRes.stdout.trim(),
      "Here:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n**Done**",
    );

    const streamJsonOutFile = path.join(tmpDir, "out", "streamed.json");
    const streamJsonFileRes = await runCliProc(
      ["--stream", "-f", "json", "-o", streamJsonOutFile, "Stream me"],
      { env },
    );
    assert.equal(streamJsonFileRes.code, 0);
    assert.equal(streamJsonFileRes.stdout, "");
    assert.ok(fs.existsSync(streamJsonOutFile));

    // Interactive chat REPL (non-TTY scripted commands including bare /save and /file usage errors)
    const chatRes = await runCliProc(["chat", "--no-stream", "-s", "repl"], {
      env,
      stdin: "/session\n/save\n/file\nhello chat\n/model 2.5 Pro\n/thinking high\n/exit\n",
    });
    assert.equal(chatRes.code, 0);
    assert.ok(chatRes.stdout.includes("Echo—UTF8"));
    assert.ok(!chatRes.stdout.includes("Echo—UTF8: /save"));
    assert.ok(!chatRes.stdout.includes("Echo—UTF8: /file"));
    assert.ok(chatRes.stderr.includes("No assistant reply yet to save.") || chatRes.stderr.includes("Usage: /save <path>"));
    assert.ok(chatRes.stderr.includes("Usage: /file <path> [prompt]"));
    assert.ok(chatRes.stdout.includes('Model set to "2.5 Pro"'));
    assert.ok(chatRes.stdout.includes('Thinking level set to "high"'));

    // Mapped error codes
    assert.equal((await runCliProc(["auth-err"], { env })).code, 4);
    assert.equal((await runCliProc(["selector-err"], { env })).code, 9);
    assert.equal((await runCliProc(["model-err"], { env })).code, 13);

    // Doctor
    const doctorRes = await runCliProc(["doctor", "--format", "json"], { env });
    assert.equal(doctorRes.code, 0);
    assert.equal(JSON.parse(doctorRes.stdout).ok, true);

    // Non-interactive mode ignores an open non-TTY stdin pipe that never sends EOF.
    const openStdinRes = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [CLI_ENTRY, "-f", "json", "Open pipe test"], {
          env: { ...process.env, ...env, GEMINI_BRIDGE_NON_INTERACTIVE: "1" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("CLI hung waiting on open stdin despite GEMINI_BRIDGE_NON_INTERACTIVE=1"));
        }, 4_000);
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.on("close", (code) => {
          clearTimeout(timer);
          child.stdin.destroy();
          resolve({
            code: code ?? 1,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
      },
    );
    assert.equal(openStdinRes.code, 0, openStdinRes.stderr || openStdinRes.stdout);
    assert.ok(JSON.parse(openStdinRes.stdout).markdown.includes("Open pipe test"));
  });

  it("starts and stops a background daemon on an isolated ephemeral port", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-daemon-test-"));
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    const env = {
      GEMINI_BRIDGE_HOME: tmpDir,
      GEMINI_BRIDGE_URL: url,
      GEMINI_BRIDGE_AUTO_START: "0",
      GEMINI_BRIDGE_WAIT_EXT_MS: "0",
    };

    try {
      const startRes = await runCliProc(["serve", "--daemon", "--port", String(port)], { env });
      assert.equal(startRes.code, 0, startRes.stderr || startRes.stdout);
      assert.ok(startRes.stdout.includes("Started bridge daemon"));

      const statusRes = await runCliProc(["status", "--url", url], { env });
      assert.equal(statusRes.code, 10); // Server running, no Chrome extension connected
      assert.ok(statusRes.stdout.includes("Server: OK"));

      // Stopping a different URL must NOT kill the active daemon recorded in server.pid.
      const otherPort = await getFreePort();
      const wrongStopRes = await runCliProc(["stop", "--url", `http://127.0.0.1:${otherPort}`], { env });
      assert.equal(wrongStopRes.code, 0);
      assert.ok(wrongStopRes.stdout.includes("No running bridge server found"));

      const stillAliveRes = await runCliProc(["status", "--url", url], { env });
      assert.equal(stillAliveRes.code, 10);
      assert.ok(stillAliveRes.stdout.includes("Server: OK"));

      const stopRes = await runCliProc(["stop", "--url", url], { env });
      assert.equal(stopRes.code, 0, stopRes.stderr || stopRes.stdout);
      assert.ok(stopRes.stdout.includes("Stopped bridge server"));
    } finally {
      await runCliProc(["stop", "--url", url], { env }).catch(() => undefined);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
