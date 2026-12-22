import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BridgeError } from "@gemini-web-bridge/shared";
import {
  ThreadCache,
  executeCanonicalTurn,
  parseToolCallResponse,
  renderPromptForTurn,
  resolveGeminiModelSpec,
} from "../src/proxy/tool-bridge.js";
import type { BridgeTurnArgs, CanonicalRequest, CanonicalTool } from "../src/proxy/types.js";

const SAMPLE_TOOLS: CanonicalTool[] = [
  {
    name: "read_file",
    description: "Read a UTF-8 file from disk.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        limit: { type: "integer" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_dir",
    description: "List directory entries.",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string" },
      },
      required: ["dir"],
    },
  },
];

describe("tool-bridge", () => {
  it("resolves Gemini models, thinking suffixes, foreign placeholders, and env override", () => {
    const emptyEnv = {} as NodeJS.ProcessEnv;
    assert.deepEqual(resolveGeminiModelSpec("Neon:high", undefined, emptyEnv), {
      model: "Neon",
      thinkingLevel: "high",
      modelKey: "Neon:high",
    });
    assert.deepEqual(resolveGeminiModelSpec("claude-3-5-haiku-20241022", undefined, emptyEnv), {
      model: "Auto",
      modelKey: "Auto:(default)",
    });
    assert.deepEqual(resolveGeminiModelSpec("gpt-5", "medium", emptyEnv), {
      thinkingLevel: "medium",
      modelKey: "(active):medium",
    });
    assert.deepEqual(
      resolveGeminiModelSpec("claude-sonnet-4", undefined, {
        GEMINI_BRIDGE_PROXY_DEFAULT_MODEL: "Neon/low",
      } as NodeJS.ProcessEnv),
      {
        model: "Neon",
        thinkingLevel: "low",
        modelKey: "Neon:low",
      },
    );
  });

  it("parses parallel tool calls, ignores code fences, strips hallucinated results, and cleans trailing commas", () => {
    const raw = [
      "Here is an example syntax to ignore:",
      "```xml",
      '<gwb_tool_call>{"name":"read_file","arguments":{"path":"ignored.ts"}}</gwb_tool_call>',
      "```",
      'Also ignore inline `<gwb_tool_call>{"name":"read_file","arguments":{"path":"inline.ts"}}</gwb_tool_call>`.',
      "",
      "I will inspect both files now.",
      "<gwb_tool_call>",
      '{"name": "read_file", "arguments": {"path": "a.ts", "limit": 20,}}',
      "</gwb_tool_call>",
      "<gwb_tool_call>",
      '{"name": "list_dir", "arguments": {"dir": "src"}}',
      "</gwb_tool_call>",
      "<gwb_tool_result id=\"fake\" status=\"ok\">SHOULD BE DROPPED</gwb_tool_result>",
      "Trailing hallucinated text.",
    ].join("\n");

    const parsed = parseToolCallResponse(raw, SAMPLE_TOOLS, "auto");
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.toolCalls.length, 2);
    assert.equal(parsed.toolCalls[0]?.name, "read_file");
    assert.deepEqual(parsed.toolCalls[0]?.arguments, { path: "a.ts", limit: 20 });
    assert.equal(parsed.toolCalls[1]?.name, "list_dir");
    assert.deepEqual(parsed.toolCalls[1]?.arguments, { dir: "src" });
    assert.ok(parsed.prose.includes("ignored.ts"));
    assert.ok(parsed.prose.includes("I will inspect both files now."));
    assert.ok(!parsed.prose.includes("SHOULD BE DROPPED"));
    assert.ok(!parsed.prose.includes("Trailing hallucinated text."));
  });

  it("rejects invalid JSON, unknown tools, missing required args, wrong types, and unclosed tags", () => {
    const badJson = parseToolCallResponse(
      "<gwb_tool_call>{bad json</gwb_tool_call>",
      SAMPLE_TOOLS,
      "auto",
    );
    assert.equal(badJson.toolCalls.length, 0);
    assert.ok(badJson.errors.some((e) => e.includes("Invalid JSON")));

    const unknownTool = parseToolCallResponse(
      '<gwb_tool_call>{"name":"nope","arguments":{}}</gwb_tool_call>',
      SAMPLE_TOOLS,
      "auto",
    );
    assert.ok(unknownTool.errors.some((e) => e.includes('Unknown tool "nope"')));

    const missingArg = parseToolCallResponse(
      '<gwb_tool_call>{"name":"read_file","arguments":{}}</gwb_tool_call>',
      SAMPLE_TOOLS,
      "auto",
    );
    assert.ok(missingArg.errors.some((e) => e.includes('missing required argument "path"')));

    const wrongType = parseToolCallResponse(
      '<gwb_tool_call>{"name":"read_file","arguments":{"path":"a.ts","limit":"ten"}}</gwb_tool_call>',
      SAMPLE_TOOLS,
      "auto",
    );
    assert.ok(wrongType.errors.some((e) => e.includes('type "integer"')));

    const unclosed = parseToolCallResponse(
      '<gwb_tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}',
      SAMPLE_TOOLS,
      "auto",
    );
    assert.ok(unclosed.errors.some((e) => e.includes("Unclosed")));
  });

  it("performs at most 1 repair retry and fails cleanly with 502-mappable error if repair fails", async () => {
    const cache = new ThreadCache();
    const req: CanonicalRequest = {
      requestedModel: "Neon",
      messages: [{ role: "user", text: "Read package.json" }],
      tools: SAMPLE_TOOLS,
      toolChoice: "required",
      stream: false,
    };

    const seen: BridgeTurnArgs[] = [];
    const repaired = await executeCanonicalTurn(
      req,
      async (args) => {
        seen.push(args);
        if (seen.length === 1) {
          return {
            requestId: "r1",
            markdown: '<gwb_tool_call>{"name":"read_file","arguments":{}}</gwb_tool_call>',
            text: "",
            codeBlocks: [],
            conversationId: "conv-repair",
            mode: args.mode,
            timing: { firstTokenMs: 1, generationMs: 2 },
          };
        }
        return {
          requestId: "r2",
          markdown: '<gwb_tool_call>{"name":"read_file","arguments":{"path":"package.json"}}</gwb_tool_call>',
          text: "",
          codeBlocks: [],
          conversationId: "conv-repair",
          mode: args.mode,
          timing: { firstTokenMs: 1, generationMs: 2 },
        };
      },
      { env: {} as NodeJS.ProcessEnv, threadCache: cache },
    );

    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.mode, "reuse");
    assert.equal(seen[1]?.conversationId, "conv-repair");
    assert.equal(repaired.toolCalls.length, 1);
    assert.deepEqual(repaired.toolCalls[0]?.arguments, { path: "package.json" });

    // Second failure must stop after 1 repair retry (2 total calls).
    let attempts = 0;
    await assert.rejects(
      executeCanonicalTurn(
        req,
        async (args) => {
          attempts += 1;
          return {
            requestId: `bad-${attempts}`,
            markdown: "Plain text without tool call",
            text: "Plain text",
            codeBlocks: [],
            conversationId: "conv-fail",
            mode: args.mode,
            timing: { firstTokenMs: 1, generationMs: 2 },
          };
        },
        { env: {} as NodeJS.ProcessEnv, threadCache: new ThreadCache() },
      ),
      (err: unknown) =>
        err instanceof BridgeError &&
        err.retryable === false &&
        Array.isArray(err.details?.validationErrors),
    );
    assert.equal(attempts, 2);
  });

  it("reuses cached threads across reordered tool-call keys and truncates older tool results on miss", async () => {
    const cache = new ThreadCache();
    const firstReq: CanonicalRequest = {
      requestedModel: "Neon",
      system: "Be concise.",
      messages: [{ role: "user", text: "Inspect a.ts" }],
      tools: SAMPLE_TOOLS,
      toolChoice: "auto",
      stream: false,
    };

    const turn1 = await executeCanonicalTurn(
      firstReq,
      async (args) => ({
        requestId: "t1",
        markdown: '<gwb_tool_call>{"name":"read_file","arguments":{"path":"a.ts","limit":5}}</gwb_tool_call>',
        text: "",
        codeBlocks: [],
        conversationId: "conv-lru-1",
        mode: args.mode,
        timing: { firstTokenMs: 1, generationMs: 2 },
      }),
      { env: {} as NodeJS.ProcessEnv, threadCache: cache },
    );

    const callId = turn1.toolCalls[0]!.id;
    // Reorder keys in echoed assistant tool call arguments (`limit` before `path`) -> must still hit ThreadCache!
    const followUp: CanonicalRequest = {
      ...firstReq,
      messages: [
        { role: "user", text: "Inspect a.ts" },
        {
          role: "assistant",
          toolCalls: [{ id: callId, name: "read_file", arguments: { limit: 5, path: "a.ts" } }],
        },
        {
          role: "tool",
          toolResults: [{ toolCallId: callId, name: "read_file", content: "export const ok = true;" }],
        },
      ],
    };

    const renderedReuse = renderPromptForTurn(followUp, "Neon:(default)", cache);
    assert.equal(renderedReuse.mode, "reuse");
    assert.equal(renderedReuse.conversationId, "conv-lru-1");
    assert.ok(renderedReuse.prompt.includes("export const ok = true;"));
    assert.ok(!renderedReuse.prompt.includes("## Tool Calling Protocol"));

    // Cache miss with huge older tool output truncates older tool result first while keeping latest intact.
    const hugeReq: CanonicalRequest = {
      requestedModel: "Neon",
      messages: [
        { role: "user", text: "Read old" },
        { role: "assistant", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "old.ts" } }] },
        { role: "tool", toolResults: [{ toolCallId: "c1", name: "read_file", content: "X".repeat(5_000) }] },
        { role: "user", text: "Read latest" },
        { role: "tool", toolResults: [{ toolCallId: "c2", name: "read_file", content: "LATEST_DATA" }] },
      ],
      tools: SAMPLE_TOOLS,
      toolChoice: "auto",
      stream: false,
    };
    const renderedTruncated = renderPromptForTurn(hugeReq, "Neon:(default)", new ThreadCache(), 2_500);
    assert.equal(renderedTruncated.mode, "new");
    assert.ok(renderedTruncated.prompt.includes("[truncated "));
    assert.ok(renderedTruncated.prompt.includes("LATEST_DATA"));
  });
});
