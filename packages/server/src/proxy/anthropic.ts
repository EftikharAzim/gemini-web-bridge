import crypto from "node:crypto";
import type http from "node:http";
import { BridgeError } from "@gemini-web-bridge/shared";
import type { ThinkingLevel } from "@gemini-web-bridge/shared";
import { getProxyErrorStatus } from "./openai-chat.js";
import {
  estimateRequestTokens,
  executeCanonicalTurn,
  mapEffortToThinkingLevel,
  prepareCanonicalTurn,
} from "./tool-bridge.js";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalTool,
  CanonicalToolCall,
  CanonicalToolChoice,
  CanonicalToolResult,
  ProxyDependencies,
  ProxyRequestMeta,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function anthropicErrorType(code: BridgeError["code"]): string {
  switch (code) {
    case "UNAUTHORIZED":
    case "AUTH_REQUIRED":
      return "authentication_error";
    case "CHALLENGE_REQUIRED":
      return "permission_error";
    case "RATE_LIMITED":
      return "rate_limit_error";
    case "INVALID_REQUEST":
    case "MODEL_NOT_FOUND":
      return "invalid_request_error";
    default:
      return "api_error";
  }
}

export function sendAnthropicError(
  res: http.ServerResponse,
  err: BridgeError,
  statusOverride?: number,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const status = statusOverride ?? getProxyErrorStatus(err);
  const payload = JSON.stringify(
    {
      type: "error",
      error: {
        type: anthropicErrorType(err.code),
        message: err.message,
        code: err.code,
        hint: err.hint,
        retryable: err.retryable,
        requires_human_action: err.requiresHumanAction,
      },
    },
    null,
    2,
  );
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function parseAnthropicPayload(
  raw: unknown,
  requireMessages: boolean,
): CanonicalRequest {
  if (!isRecord(raw)) {
    throw new BridgeError("INVALID_REQUEST", "Request body must be a JSON object.");
  }

  const system = extractTextBlocks(raw.system).trim();
  const messages: CanonicalMessage[] = [];
  const toolNameByCallId = new Map<string, string>();

  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  if (requireMessages && rawMessages.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "`messages` must be a non-empty array.");
  }

  for (const msg of rawMessages) {
    if (!isRecord(msg) || (msg.role !== "user" && msg.role !== "assistant")) {
      continue;
    }

    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, text: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) {
      continue;
    }

    const textParts: string[] = [];
    const toolCalls: CanonicalToolCall[] = [];
    const toolResults: CanonicalToolResult[] = [];

    for (const block of msg.content) {
      if (typeof block === "string") {
        textParts.push(block);
        continue;
      }
      if (!isRecord(block) || typeof block.type !== "string") {
        continue;
      }
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        const id = typeof block.id === "string" ? block.id : `toolu_${crypto.randomBytes(6).toString("hex")}`;
        toolNameByCallId.set(id, block.name);
        toolCalls.push({
          id,
          name: block.name,
          arguments: isRecord(block.input) ? block.input : {},
        });
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const name = toolNameByCallId.get(block.tool_use_id);
        toolResults.push({
          toolCallId: block.tool_use_id,
          ...(name ? { name } : {}),
          content: extractTextBlocks(block.content),
          ...(block.is_error === true ? { isError: true } : {}),
        });
      }
      // Ignore thinking / redacted_thinking blocks when replaying into Gemini web.
    }

    const joinedText = textParts.join("\n");
    messages.push({
      role: toolResults.length > 0 && !joinedText && msg.role === "user" ? "tool" : msg.role,
      ...(joinedText ? { text: joinedText } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(toolResults.length > 0 ? { toolResults } : {}),
    });
  }

  if (requireMessages && messages.length === 0) {
    throw new BridgeError(
      "INVALID_REQUEST",
      "`messages` must contain at least one valid user or assistant message.",
    );
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(raw.tools)) {
    for (const tool of raw.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string" || tool.name.trim().length === 0) {
        continue;
      }
      tools.push({
        name: tool.name.trim(),
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: isRecord(tool.input_schema)
          ? tool.input_schema
          : { type: "object", properties: {} },
      });
    }
  }

  let toolChoice: CanonicalToolChoice = "auto";
  if (isRecord(raw.tool_choice) && typeof raw.tool_choice.type === "string") {
    if (raw.tool_choice.type === "any") {
      toolChoice = "required";
    } else if (raw.tool_choice.type === "none") {
      toolChoice = "none";
    } else if (raw.tool_choice.type === "tool" && typeof raw.tool_choice.name === "string") {
      toolChoice = { type: "tool", name: raw.tool_choice.name };
    }
  }

  let thinkingLevel: ThinkingLevel | undefined;
  if (isRecord(raw.thinking)) {
    if (typeof raw.thinking.effort === "string") {
      thinkingLevel = mapEffortToThinkingLevel(raw.thinking.effort);
    } else if (typeof raw.thinking.budget_tokens === "number") {
      if (raw.thinking.budget_tokens >= 16_000) {
        thinkingLevel = "high";
      } else if (raw.thinking.budget_tokens >= 4_000) {
        thinkingLevel = "medium";
      } else if (raw.thinking.budget_tokens > 0) {
        thinkingLevel = "low";
      }
    }
  }

  return {
    requestedModel: typeof raw.model === "string" ? raw.model : "",
    ...(system ? { system } : {}),
    messages,
    tools,
    toolChoice,
    thinkingLevel,
    maxOutputTokens: typeof raw.max_tokens === "number" ? raw.max_tokens : undefined,
    stream: raw.stream === true,
  };
}

export function handleAnthropicCountTokens(
  rawBody: unknown,
  res: http.ServerResponse,
  meta?: ProxyRequestMeta,
): void {
  try {
    const canonical = parseAnthropicPayload(rawBody, false);
    const inputTokens = estimateRequestTokens(canonical);
    const payload = JSON.stringify({ input_tokens: inputTokens });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload, "utf8"),
      "Cache-Control": "no-store",
    });
    res.end(payload);
  } catch (err) {
    const bridgeErr =
      err instanceof BridgeError
        ? err
        : new BridgeError("INVALID_REQUEST", err instanceof Error ? err.message : String(err));
    if (meta) {
      meta.errorCode = bridgeErr.code;
    }
    sendAnthropicError(res, bridgeErr);
  }
}

export async function handleAnthropicMessages(
  rawBody: unknown,
  res: http.ServerResponse,
  deps: ProxyDependencies,
  signal?: AbortSignal,
  meta?: ProxyRequestMeta,
): Promise<void> {
  let canonical: CanonicalRequest;
  try {
    canonical = parseAnthropicPayload(rawBody, true);
    if (meta) {
      meta.stream = canonical.stream;
    }
  } catch (err) {
    const bridgeErr =
      err instanceof BridgeError
        ? err
        : new BridgeError("INVALID_REQUEST", err instanceof Error ? err.message : String(err));
    if (meta) {
      meta.errorCode = bridgeErr.code;
    }
    sendAnthropicError(res, bridgeErr);
    return;
  }

  const msgId = `msg_${crypto.randomBytes(8).toString("hex")}`;
  const toolsActive = canonical.tools.length > 0 && canonical.toolChoice !== "none";
  const initialModel = canonical.requestedModel || "gemini-web";

  const sendEvent = (eventType: string, data: Record<string, unknown>) => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  let sseStarted = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let liveTextBlockStarted = false;
  let liveTextAccum = "";

  try {
    const prepared = prepareCanonicalTurn(canonical, {
      env: deps.env,
      defaultModel: deps.defaultModel,
      maxPromptChars: deps.maxPromptChars,
      threadCache: deps.threadCache,
    });
    if (meta) {
      meta.mode = prepared.rendered.mode;
      meta.cache = prepared.rendered.mode === "reuse" ? "hit" : "miss";
      meta.promptChars = prepared.rendered.prompt.length;
      meta.model = prepared.modelSpec.model;
      meta.thinkingLevel = prepared.modelSpec.thinkingLevel;
    }
    if (deps.isExtensionConnected && !deps.isExtensionConnected()) {
      throw new BridgeError(
        "EXTENSION_DISCONNECTED",
        "Chrome extension is not connected to the bridge server.",
      );
    }

    if (canonical.stream) {
      sseStarted = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      sendEvent("message_start", {
        type: "message_start",
        message: {
          id: msgId,
          type: "message",
          role: "assistant",
          model: initialModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: estimateRequestTokens(canonical), output_tokens: 0 },
        },
      });
      keepaliveTimer = setInterval(() => {
        sendEvent("ping", { type: "ping" });
      }, deps.keepaliveMs);
      keepaliveTimer.unref?.();
    }

    const result = await executeCanonicalTurn(canonical, deps.runTurn, {
      env: deps.env,
      defaultModel: deps.defaultModel,
      maxPromptChars: deps.maxPromptChars,
      threadCache: deps.threadCache,
      prepared,
      signal,
      onTextDelta:
        canonical.stream && !toolsActive
          ? (delta) => {
              if (!liveTextBlockStarted) {
                liveTextBlockStarted = true;
                sendEvent("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                });
              }
              liveTextAccum += delta;
              sendEvent("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: delta },
              });
            }
          : undefined,
    });
    if (meta) {
      meta.model = result.model;
      meta.toolCalls = result.toolCalls.length;
    }

    const stopReason = result.stopReason === "tool_calls" ? "tool_use" : "end_turn";
    const contentBlocks: Array<Record<string, unknown>> = [];
    if (result.text.length > 0 || result.toolCalls.length === 0) {
      contentBlocks.push({ type: "text", text: result.text });
    }
    for (const tc of result.toolCalls) {
      contentBlocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.arguments,
      });
    }

    if (!canonical.stream) {
      const payload = JSON.stringify(
        {
          id: msgId,
          type: "message",
          role: "assistant",
          model: result.model,
          content: contentBlocks,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: {
            input_tokens: result.inputTokens,
            output_tokens: result.outputTokens,
          },
        },
        null,
        2,
      );
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload, "utf8"),
        "Cache-Control": "no-store",
      });
      res.end(payload);
      return;
    }

    let blockIndex = 0;
    if (result.text.length > 0 || result.toolCalls.length === 0) {
      if (!liveTextBlockStarted) {
        sendEvent("content_block_start", {
          type: "content_block_start",
          index: blockIndex,
          content_block: { type: "text", text: "" },
        });
        if (result.text) {
          sendEvent("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: result.text },
          });
        }
      } else if (result.text.length > liveTextAccum.length && result.text.startsWith(liveTextAccum)) {
        sendEvent("content_block_delta", {
          type: "content_block_delta",
          index: blockIndex,
          delta: { type: "text_delta", text: result.text.slice(liveTextAccum.length) },
        });
      }
      sendEvent("content_block_stop", {
        type: "content_block_stop",
        index: blockIndex,
      });
      blockIndex += 1;
    }

    for (const tc of result.toolCalls) {
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
      });
      sendEvent("content_block_delta", {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.arguments) },
      });
      sendEvent("content_block_stop", {
        type: "content_block_stop",
        index: blockIndex,
      });
      blockIndex += 1;
    }

    sendEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: result.outputTokens },
    });
    sendEvent("message_stop", { type: "message_stop" });

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch (err) {
    const bridgeErr =
      err instanceof BridgeError
        ? err
        : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    if (meta) {
      meta.errorCode = bridgeErr.code;
    }
    if (sseStarted) {
      sendEvent("error", {
        type: "error",
        error: {
          type: anthropicErrorType(bridgeErr.code),
          message: bridgeErr.message,
          code: bridgeErr.code,
          hint: bridgeErr.hint,
          retryable: bridgeErr.retryable,
          requires_human_action: bridgeErr.requiresHumanAction,
        },
      });
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } else {
      sendAnthropicError(res, bridgeErr);
    }
  } finally {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
    }
  }
}
