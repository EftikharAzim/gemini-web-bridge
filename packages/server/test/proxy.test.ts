import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PROTOCOL_VERSION } from "@gemini-web-bridge/shared";
import type { ServerToExtensionMessage } from "@gemini-web-bridge/shared";
import { WebSocket } from "ws";
import { createBridgeServer, formatRequestLog } from "../src/http-server.js";
import type { RequestLogEntry } from "../src/http-server.js";

async function connectMockExt(wsUrl: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, {
    headers: { Origin: "chrome-extension://proxy-test-ext" },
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
      extensionVersion: "0.1.0-proxy-test",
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

describe("Mode B proxy routes (OpenAI Chat, OpenAI Responses, Anthropic Messages)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-proxy-test-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      proxyKeepaliveMs: 100,
    });
    const addr = await bridge.start();
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(async () => {
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { url: addr.url, token: bridge.token, ws };
  }

  it("supports auth formats, OpenAI Chat Completions, parallel tool calls, repair retry, and thread reuse", async () => {
    const { url, token, ws } = await setup();

    // Auth errors return protocol-native shapes.
    const oai401 = await fetch(`${url}/openai/v1/models`);
    assert.equal(oai401.status, 401);
    const oai401Body = (await oai401.json()) as { error: { type: string; requires_human_action: boolean } };
    assert.equal(oai401Body.error.type, "authentication_error");
    assert.equal(oai401Body.error.requires_human_action, true);

    const ant401 = await fetch(`${url}/anthropic/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(ant401.status, 401);
    const ant401Body = (await ant401.json()) as { type: string; error: { type: string } };
    assert.equal(ant401Body.type, "error");
    assert.equal(ant401Body.error.type, "authentication_error");

    const seenRuns: Array<{ prompt: string; mode: string; conversationId?: string; model?: string; thinkingLevel?: string }> = [];
    let toolRepairCount = 0;

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "list_models") {
        ws.send(
          JSON.stringify({
            type: "models_result",
            requestId: msg.requestId,
            result: {
              currentModel: "Neon",
              models: [
                { name: "Auto", description: "Fast", selected: false, disabled: false },
                { name: "Neon", description: "Deep", selected: true, disabled: false },
              ],
            },
          }),
        );
        return;
      }
      if (msg.type === "run_prompt") {
        const { requestId, prompt, mode, conversationId, model, thinkingLevel, stream } = msg.payload;
        seenRuns.push({ prompt, mode, conversationId, model, thinkingLevel });

        if (prompt.includes("stream-plain")) {
          if (stream) {
            ws.send(
              JSON.stringify({
                type: "prompt_chunk",
                requestId,
                delta: "Hello ",
                markdown: "Hello ",
                text: "Hello ",
              }),
            );
          }
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Hello **world**",
                text: "Hello world",
                codeBlocks: [],
                conversationId: "conv-plain",
                mode,
                model: model ?? "Neon",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }

        if (prompt.includes("trigger-parallel") || prompt.includes("failed validation:")) {
          if (toolRepairCount === 0) {
            toolRepairCount += 1;
            ws.send(
              JSON.stringify({
                type: "prompt_result",
                payload: {
                  requestId,
                  markdown: '<gwb_tool_call>{"name":"read_file","arguments":{}}</gwb_tool_call>',
                  text: "",
                  codeBlocks: [],
                  conversationId: "conv-oai-tools",
                  mode,
                  model: "Neon",
                  timing: { firstTokenMs: 5, generationMs: 10 },
                },
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown:
                  'Checking both:\n<gwb_tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</gwb_tool_call>\n<gwb_tool_call>{"name":"read_file","arguments":{"path":"b.ts"}}</gwb_tool_call>',
                text: "",
                codeBlocks: [],
                conversationId: "conv-oai-tools",
                mode,
                model: "Neon",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }

        if (prompt.includes("FILE_CONTENT_OK")) {
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Both files look good.",
                text: "Both files look good.",
                codeBlocks: [],
                conversationId: conversationId ?? "conv-oai-tools",
                mode,
                model: "Neon",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }

        ws.send(
          JSON.stringify({
            type: "prompt_error",
            requestId,
            error: { code: "INTERNAL_ERROR", message: `Unexpected test prompt: ${prompt.slice(0, 80)}` },
          }),
        );
      }
    });

    // GET /openai/v1/models
    const modelsRes = await fetch(`${url}/openai/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(modelsRes.status, 200);
    const models = (await modelsRes.json()) as { object: string; data: Array<{ id: string }> };
    assert.equal(models.object, "list");
    assert.deepEqual(models.data.map((m) => m.id), ["Auto", "Neon"]);

    // Streaming plain text
    const streamRes = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "stream-plain" }],
      }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('"content":"Hello "'));
    assert.ok(sseText.includes('"finish_reason":"stop"'));
    assert.ok(sseText.includes('"total_tokens"'));
    assert.ok(sseText.includes("data: [DONE]"));

    // Multi-turn streaming with tools + transparent repair retry + thread reuse
    const tools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ];
    const toolTurn1 = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        stream: true,
        tools,
        messages: [{ role: "user", content: "trigger-parallel" }],
      }),
    });
    assert.equal(toolTurn1.status, 200);
    const toolSse = await toolTurn1.text();
    assert.ok(toolSse.includes('"finish_reason":"tool_calls"'));
    const dataFrames = toolSse
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as { choices: Array<{ delta: { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }> });
    const extractedCalls = dataFrames.flatMap((f) => f.choices[0]?.delta.tool_calls ?? []);
    assert.equal(extractedCalls.length, 2);

    const toolTurn2 = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        tools,
        messages: [
          { role: "user", content: "trigger-parallel" },
          {
            role: "assistant",
            content: "Checking both:",
            tool_calls: extractedCalls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.function.name, arguments: c.function.arguments },
            })),
          },
          { role: "tool", tool_call_id: extractedCalls[0]!.id, content: "FILE_CONTENT_OK A" },
          { role: "tool", tool_call_id: extractedCalls[1]!.id, content: "FILE_CONTENT_OK B" },
        ],
      }),
    });
    assert.equal(toolTurn2.status, 200);
    const turn2Json = (await toolTurn2.json()) as {
      choices: Array<{ finish_reason: string; message: { content: string } }>;
    };
    assert.equal(turn2Json.choices[0]?.finish_reason, "stop");
    assert.equal(turn2Json.choices[0]?.message.content, "Both files look good.");
    assert.equal(seenRuns[seenRuns.length - 2]?.mode, "reuse");
    assert.equal(seenRuns[seenRuns.length - 2]?.conversationId, "conv-oai-tools");
    assert.equal(seenRuns[seenRuns.length - 1]?.mode, "reuse");
    assert.equal(seenRuns[seenRuns.length - 1]?.conversationId, "conv-oai-tools");
  });

  it("supports OpenAI Responses API and Anthropic Messages + count_tokens + AUTH_REQUIRED mapping", async () => {
    const { url, token, ws } = await setup();
    let listOrPromptCalls = 0;

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        listOrPromptCalls += 1;
        const { requestId, prompt, mode, conversationId, model, thinkingLevel } = msg.payload;
        if (prompt.includes("auth-fail")) {
          ws.send(
            JSON.stringify({
              type: "prompt_error",
              requestId,
              error: { code: "AUTH_REQUIRED", message: "Sign in needed" },
            }),
          );
          return;
        }
        if (prompt.includes("codex-call")) {
          assert.equal(thinkingLevel, "high");
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: 'Running shell.\n<gwb_tool_call>{"name":"exec_cmd","arguments":{"cmd":"git status"}}</gwb_tool_call>',
                text: "",
                codeBlocks: [],
                conversationId: "conv-resp-1",
                mode,
                model: "Neon",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }
        if (prompt.includes("clean working tree")) {
          assert.equal(mode, "reuse");
          assert.equal(conversationId, "conv-resp-1");
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Repo is clean.",
                text: "Repo is clean.",
                codeBlocks: [],
                conversationId: "conv-resp-1",
                mode,
                model: "Neon",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }
        if (prompt.includes("claude-tool")) {
          assert.equal(model, "Auto"); // claude-3-5-haiku maps to Auto
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: 'Reading file.\n<gwb_tool_call>{"name":"Read","arguments":{"file_path":"README.md"}}</gwb_tool_call>',
                text: "",
                codeBlocks: [],
                conversationId: "conv-ant-1",
                mode,
                model: "Auto",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }
        if (prompt.includes("README_OK")) {
          assert.equal(mode, "reuse");
          assert.equal(conversationId, "conv-ant-1");
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "README looks great.",
                text: "README looks great.",
                codeBlocks: [],
                conversationId: "conv-ant-1",
                mode,
                model: "Auto",
                timing: { firstTokenMs: 5, generationMs: 10 },
              },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: "prompt_error",
            requestId,
            error: { code: "INTERNAL_ERROR", message: `Unexpected test prompt: ${prompt.slice(0, 80)}` },
          }),
        );
      }
    });

    // Anthropic count_tokens via x-api-key header must NOT touch Chrome extension.
    const countRes = await fetch(`${url}/anthropic/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "x-api-key": token, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-haiku-20241022",
        system: "System prompt",
        messages: [{ role: "user", content: "Hello world!" }],
      }),
    });
    assert.equal(countRes.status, 200);
    const countJson = (await countRes.json()) as { input_tokens: number };
    assert.ok(countJson.input_tokens > 0);
    assert.equal(listOrPromptCalls, 0);

    // OpenAI Responses streaming tool call + follow-up function_call_output reuse
    const respRes = await fetch(`${url}/openai/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        reasoning: { effort: "high" },
        stream: true,
        tools: [
          {
            type: "function",
            name: "exec_cmd",
            description: "Run command",
            parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
          },
        ],
        input: "codex-call",
      }),
    });
    assert.equal(respRes.status, 200);
    const respSse = await respRes.text();
    assert.ok(respSse.includes("event: response.created"));
    assert.ok(respSse.includes("event: response.function_call_arguments.delta"));
    assert.ok(respSse.includes("event: response.completed"));
    const completedLine = respSse
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"type":"response.completed"'))!;
    const completedEvent = JSON.parse(completedLine.slice(6)) as {
      response: { output: Array<{ type: string; call_id?: string; name?: string; arguments?: string }> };
    };
    const fnCall = completedEvent.response.output.find((o) => o.type === "function_call")!;
    assert.equal(fnCall.name, "exec_cmd");

    const respFollowUp = await fetch(`${url}/openai/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        reasoning: { effort: "high" },
        tools: [
          {
            type: "function",
            name: "exec_cmd",
            description: "Run command",
            parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
          },
        ],
        input: [
          { role: "user", content: "codex-call" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Running shell." }] },
          { type: "reasoning", id: "rs_1", summary: [] },
          { type: "function_call", call_id: fnCall.call_id, name: "exec_cmd", arguments: fnCall.arguments },
          { type: "function_call_output", call_id: fnCall.call_id, output: "clean working tree" },
        ],
      }),
    });
    assert.equal(respFollowUp.status, 200);
    const respJson = (await respFollowUp.json()) as { output_text: string };
    assert.equal(respJson.output_text, "Repo is clean.");

    // Anthropic Messages streaming tool_use + follow-up tool_result reuse
    const antRes = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-haiku-20241022",
        stream: true,
        max_tokens: 1024,
        tools: [
          {
            name: "Read",
            description: "Read file",
            input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
          },
        ],
        messages: [{ role: "user", content: "claude-tool" }],
      }),
    });
    assert.equal(antRes.status, 200);
    const antSse = await antRes.text();
    assert.ok(antSse.includes("event: message_start"));
    assert.ok(antSse.includes('"text_delta"'));
    assert.ok(antSse.includes('"input_json_delta"'));
    assert.ok(antSse.includes('"stop_reason":"tool_use"'));
    assert.ok(antSse.includes("event: message_stop"));

    const toolStartLine = antSse
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"type":"tool_use"'))!;
    const toolStart = JSON.parse(toolStartLine.slice(6)) as {
      content_block: { id: string; name: string };
    };
    const antFollowUp = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-haiku-20241022",
        max_tokens: 1024,
        tools: [
          {
            name: "Read",
            description: "Read file",
            input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
          },
        ],
        messages: [
          { role: "user", content: "claude-tool" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Reading file." },
              { type: "tool_use", id: toolStart.content_block.id, name: "Read", input: { file_path: "README.md" } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: toolStart.content_block.id, content: "README_OK" }],
          },
        ],
      }),
    });
    assert.equal(antFollowUp.status, 200);
    const antJson = (await antFollowUp.json()) as { stop_reason: string; content: Array<{ text: string }> };
    assert.equal(antJson.stop_reason, "end_turn");
    assert.equal(antJson.content[0]?.text, "README looks great.");

    // AUTH_REQUIRED maps cleanly to Anthropic authentication_error with requires_human_action=true
    const authRes = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        max_tokens: 100,
        messages: [{ role: "user", content: "auth-fail" }],
      }),
    });
    assert.equal(authRes.status, 401);
    const authBody = (await authRes.json()) as {
      type: string;
      error: { type: string; code: string; retryable: boolean; requires_human_action: boolean };
    };
    assert.equal(authBody.type, "error");
    assert.equal(authBody.error.type, "authentication_error");
    assert.equal(authBody.error.code, "AUTH_REQUIRED");
    assert.equal(authBody.error.retryable, false);
    assert.equal(authBody.error.requires_human_action, true);
  });

  it("rejects empty/image-only prompts with HTTP 400 and disconnected streams with HTTP 503 before SSE headers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-proxy-preflight-"));
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      proxyKeepaliveMs: 100,
    });
    const addr = await bridge.start();
    cleanups.push(async () => {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // No extension connected: streaming requests must fail with HTTP 503 JSON, not HTTP 200 SSE.
    const oai503 = await fetch(`${addr.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    assert.equal(oai503.status, 503);
    assert.match(oai503.headers.get("content-type") ?? "", /application\/json/);

    const resp503 = await fetch(`${addr.url}/openai/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        input: "Hello",
      }),
    });
    assert.equal(resp503.status, 503);
    assert.match(resp503.headers.get("content-type") ?? "", /application\/json/);

    const ant503 = await fetch(`${addr.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    assert.equal(ant503.status, 503);
    assert.match(ant503.headers.get("content-type") ?? "", /application\/json/);

    // Connect extension and verify empty / image-only payloads return HTTP 400 without dispatching.
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(() => ws.close());
    let dispatched = 0;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        dispatched += 1;
      }
    });

    const oaiEmpty = await fetch(`${addr.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }],
      }),
    });
    assert.equal(oaiEmpty.status, 400);

    const respEmpty = await fetch(`${addr.url}/openai/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        input: [{ type: "reasoning", id: "rs_only", summary: [] }],
      }),
    });
    assert.equal(respEmpty.status, 400);

    const antEmpty = await fetch(`${addr.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Auto",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "system", content: "ignored role" }],
      }),
    });
    assert.equal(antEmpty.status, 400);
    assert.equal(dispatched, 0);
  });

  it("supports configurable and thinking-aware Mode B timeouts with clamping", async () => {
    const runScenario = async (env: NodeJS.ProcessEnv, requestBody: Record<string, unknown>) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-proxy-timeout-"));
      const bridge = createBridgeServer({
        host: "127.0.0.1",
        port: 0,
        homeDir: tmpDir,
        env,
      });
      const addr = await bridge.start();
      const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
      let seenTimeouts: { firstTokenTimeoutMs: number; totalTimeoutMs: number } | null = null;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
        if (msg.type === "run_prompt") {
          seenTimeouts = {
            firstTokenTimeoutMs: msg.payload.firstTokenTimeoutMs,
            totalTimeoutMs: msg.payload.totalTimeoutMs,
          };
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId: msg.payload.requestId,
                markdown: "ok",
                text: "ok",
                codeBlocks: [],
                conversationId: "conv-to",
                mode: msg.payload.mode,
                timing: { firstTokenMs: 1, generationMs: 2 },
              },
            }),
          );
        }
      });
      try {
        const res = await fetch(`${addr.url}/openai/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
        });
        assert.equal(res.status, 200);
        return seenTimeouts;
      } finally {
        ws.close();
        await bridge.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    assert.deepEqual(
      await runScenario({}, { model: "Auto", messages: [{ role: "user", content: "hi" }] }),
      { firstTokenTimeoutMs: 30_000, totalTimeoutMs: 180_000 },
    );
    assert.deepEqual(
      await runScenario({}, { model: "Neon:high", messages: [{ role: "user", content: "think" }] }),
      { firstTokenTimeoutMs: 60_000, totalTimeoutMs: 180_000 },
    );
    assert.deepEqual(
      await runScenario(
        {
          GEMINI_BRIDGE_PROXY_FIRST_TOKEN_TIMEOUT_MS: "45000",
          GEMINI_BRIDGE_PROXY_TIMEOUT_MS: "240000",
        },
        { model: "Neon:high", messages: [{ role: "user", content: "env" }] },
      ),
      { firstTokenTimeoutMs: 45_000, totalTimeoutMs: 240_000 },
    );
    assert.deepEqual(
      await runScenario(
        { GEMINI_BRIDGE_PROXY_TIMEOUT_MS: "25000" },
        { model: "Neon:high", messages: [{ role: "user", content: "clamp" }] },
      ),
      { firstTokenTimeoutMs: 25_000, totalTimeoutMs: 25_000 },
    );
  });

  it("emits concise metadata-only request logs without prompt text or tokens", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-proxy-log-"));
    const logs: RequestLogEntry[] = [];
    const bridge = createBridgeServer({
      host: "127.0.0.1",
      port: 0,
      homeDir: tmpDir,
      onRequestLog: (entry) => logs.push(entry),
    });
    const addr = await bridge.start();
    const ws = await connectMockExt(`ws://${addr.host}:${addr.port}/ws`, bridge.token);
    cleanups.push(async () => {
      ws.close();
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as ServerToExtensionMessage;
      if (msg.type === "run_prompt") {
        const { requestId, prompt, mode } = msg.payload;
        if (prompt.includes("TOOL_RESULT_OK")) {
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Done.",
                text: "Done.",
                codeBlocks: [],
                conversationId: "conv-log-1",
                mode,
                model: "Neon",
                timing: { firstTokenMs: 1, generationMs: 2 },
              },
            }),
          );
          return;
        }
        if (prompt.includes("TOP_SECRET_PROMPT_STRING")) {
          ws.send(
            JSON.stringify({
              type: "prompt_result",
              payload: {
                requestId,
                markdown: "Secret handled.",
                text: "Secret handled.",
                codeBlocks: [],
                conversationId: "conv-log-v1",
                mode,
                model: "Auto",
                timing: { firstTokenMs: 1, generationMs: 2 },
              },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: "prompt_result",
            payload: {
              requestId,
              markdown: '<gwb_tool_call>{"name":"ping","arguments":{}}</gwb_tool_call>',
              text: "",
              codeBlocks: [],
              conversationId: "conv-log-1",
              mode,
              model: "Neon",
              timing: { firstTokenMs: 1, generationMs: 2 },
            },
          }),
        );
      }
    });

    const v1Res = await fetch(`${addr.url}/v1/prompt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "TOP_SECRET_PROMPT_STRING", model: "Auto" }),
    });
    assert.equal(v1Res.status, 200);

    const tools = [
      { type: "function", function: { name: "ping", description: "Ping", parameters: { type: "object", properties: {} } } },
    ];
    const t1Res = await fetch(`${addr.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "Neon", tools, messages: [{ role: "user", content: "start" }] }),
    });
    assert.equal(t1Res.status, 200);
    const t1Json = (await t1Res.json()) as {
      choices: Array<{ message: { tool_calls: Array<{ id: string }> } }>;
    };
    const callId = t1Json.choices[0]!.message.tool_calls[0]!.id;

    const t2Res = await fetch(`${addr.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "Neon",
        tools,
        messages: [
          { role: "user", content: "start" },
          { role: "assistant", content: null, tool_calls: [{ id: callId, type: "function", function: { name: "ping", arguments: "{}" } }] },
          { role: "tool", tool_call_id: callId, content: "TOOL_RESULT_OK" },
        ],
      }),
    });
    assert.equal(t2Res.status, 200);

    const unauthRes = await fetch(`${addr.url}/openai/v1/models`, {
      headers: { Authorization: "Bearer TOP_SECRET_BEARER_TOKEN" },
    });
    assert.equal(unauthRes.status, 401);

    assert.equal(logs.length, 4);
    assert.equal(logs[0]?.path, "/v1/prompt");
    assert.equal(logs[0]?.status, 200);
    assert.equal(logs[0]?.mode, "new");
    assert.equal(logs[0]?.model, "Auto");
    assert.equal(logs[0]?.promptChars, "TOP_SECRET_PROMPT_STRING".length);
    assert.ok((logs[0]?.durationMs ?? -1) >= 0);

    assert.equal(logs[1]?.path, "/openai/v1/chat/completions");
    assert.equal(logs[1]?.cache, "miss");
    assert.equal(logs[1]?.mode, "new");
    assert.equal(logs[1]?.toolCalls, 1);

    assert.equal(logs[2]?.path, "/openai/v1/chat/completions");
    assert.equal(logs[2]?.cache, "hit");
    assert.equal(logs[2]?.mode, "reuse");
    assert.equal(logs[2]?.toolCalls, 0);

    assert.equal(logs[3]?.status, 401);
    assert.equal(logs[3]?.errorCode, "UNAUTHORIZED");

    for (const entry of logs) {
      const formatted = formatRequestLog(entry);
      assert.ok(!formatted.includes("TOP_SECRET_PROMPT_STRING"));
      assert.ok(!formatted.includes("TOP_SECRET_BEARER_TOKEN"));
      assert.ok(!formatted.includes(bridge.token));
    }
  });
});
