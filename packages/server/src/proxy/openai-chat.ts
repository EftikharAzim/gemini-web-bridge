import crypto from "node:crypto";
import type http from "node:http";
import { BridgeError } from "@gemini-web-bridge/shared";
import {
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
  ProxyDependencies,
  ProxyRequestMeta,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getProxyErrorStatus(err: BridgeError): number {
  if (err.details && Array.isArray(err.details.validationErrors)) {
    return 502;
  }
  return err.httpStatus;
}

function openAiErrorType(code: BridgeError["code"]): string {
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
      return "server_error";
  }
}

export function sendOpenAiError(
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
      error: {
        message: err.message,
        type: openAiErrorType(err.code),
        code: err.code,
        param: null,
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

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (isRecord(part) && (part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function parseOpenAiToolArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseOpenAiRequest(raw: unknown): {
  canonical: CanonicalRequest;
  includeUsage: boolean;
} {
  if (!isRecord(raw)) {
    throw new BridgeError("INVALID_REQUEST", "Request body must be a JSON object.");
  }
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "`messages` must be a non-empty array.");
  }

  const systemParts: string[] = [];
  const messages: CanonicalMessage[] = [];
  const toolNameByCallId = new Map<string, string>();

  for (const item of raw.messages) {
    if (!isRecord(item) || typeof item.role !== "string") {
      throw new BridgeError("INVALID_REQUEST", "Each message must be an object with a `role`.");
    }
    const role = item.role;
    if (role === "system" || role === "developer") {
      const text = extractTextContent(item.content).trim();
      if (text) {
        systemParts.push(text);
      }
      continue;
    }
    if (role === "user") {
      messages.push({ role: "user", text: extractTextContent(item.content) });
      continue;
    }
    if (role === "assistant") {
      const text = extractTextContent(item.content);
      const toolCalls: CanonicalToolCall[] = [];
      if (Array.isArray(item.tool_calls)) {
        for (const tc of item.tool_calls) {
          if (!isRecord(tc) || typeof tc.id !== "string" || !isRecord(tc.function)) {
            continue;
          }
          const fnName = typeof tc.function.name === "string" ? tc.function.name : "";
          if (!fnName) {
            continue;
          }
          toolNameByCallId.set(tc.id, fnName);
          toolCalls.push({
            id: tc.id,
            name: fnName,
            arguments: parseOpenAiToolArguments(tc.function.arguments),
          });
        }
      }
      messages.push({
        role: "assistant",
        ...(text ? { text } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      continue;
    }
    if (role === "tool") {
      const toolCallId = typeof item.tool_call_id === "string" ? item.tool_call_id : "unknown";
      const toolName =
        typeof item.name === "string" ? item.name : toolNameByCallId.get(toolCallId);
      messages.push({
        role: "tool",
        toolResults: [
          {
            toolCallId,
            ...(toolName ? { name: toolName } : {}),
            content: extractTextContent(item.content),
          },
        ],
      });
    }
  }

  if (messages.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "`messages` must contain at least one non-system message.");
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(raw.tools)) {
    for (const tool of raw.tools) {
      if (!isRecord(tool) || tool.type !== "function" || !isRecord(tool.function)) {
        continue;
      }
      const fn = tool.function;
      if (typeof fn.name !== "string" || fn.name.trim().length === 0) {
        continue;
      }
      tools.push({
        name: fn.name.trim(),
        description: typeof fn.description === "string" ? fn.description : "",
        parameters: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} },
      });
    }
  }

  let toolChoice: CanonicalToolChoice = "auto";
  if (raw.tool_choice === "none" || raw.tool_choice === "auto" || raw.tool_choice === "required") {
    toolChoice = raw.tool_choice;
  } else if (
    isRecord(raw.tool_choice) &&
    raw.tool_choice.type === "function" &&
    isRecord(raw.tool_choice.function) &&
    typeof raw.tool_choice.function.name === "string"
  ) {
    toolChoice = { type: "tool", name: raw.tool_choice.function.name };
  }

  const stream = raw.stream === true;
  const includeUsage =
    isRecord(raw.stream_options) && raw.stream_options.include_usage === true;

  return {
    canonical: {
      requestedModel: typeof raw.model === "string" ? raw.model : "",
      ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
      messages,
      tools,
      toolChoice,
      thinkingLevel: mapEffortToThinkingLevel(raw.reasoning_effort),
      maxOutputTokens:
        typeof raw.max_completion_tokens === "number"
          ? raw.max_completion_tokens
          : typeof raw.max_tokens === "number"
            ? raw.max_tokens
            : undefined,
      stream,
    },
    includeUsage,
  };
}

export async function handleOpenAiModels(
  res: http.ServerResponse,
  deps: Pick<ProxyDependencies, "listModels">,
  signal?: AbortSignal,
  meta?: ProxyRequestMeta,
): Promise<void> {
  try {
    const modelsResult = await deps.listModels(signal);
    const created = Math.floor(Date.now() / 1000);
    const data = modelsResult.models.map((m) => ({
      id: m.name,
      object: "model",
      created,
      owned_by: "gemini-web-bridge",
    }));
    const payload = JSON.stringify({ object: "list", data }, null, 2);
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
        : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    if (meta) {
      meta.errorCode = bridgeErr.code;
    }
    sendOpenAiError(res, bridgeErr);
  }
}

export async function handleOpenAiChatCompletions(
  rawBody: unknown,
  res: http.ServerResponse,
  deps: ProxyDependencies,
  signal?: AbortSignal,
  meta?: ProxyRequestMeta,
): Promise<void> {
  let canonical: CanonicalRequest;
  let includeUsage: boolean;
  try {
    const parsed = parseOpenAiRequest(rawBody);
    canonical = parsed.canonical;
    includeUsage = parsed.includeUsage;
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
    sendOpenAiError(res, bridgeErr);
    return;
  }

  const completionId = `chatcmpl-${crypto.randomBytes(8).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const toolsActive = canonical.tools.length > 0 && canonical.toolChoice !== "none";

  const writeSse = (obj: unknown) => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    }
  };

  let sseStarted = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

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
      writeSse({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: canonical.requestedModel || "gemini-web",
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      });
      keepaliveTimer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(": keepalive\n\n");
        }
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
              writeSse({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: canonical.requestedModel || "gemini-web",
                choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
              });
            }
          : undefined,
    });
    if (meta) {
      meta.model = result.model;
      meta.toolCalls = result.toolCalls.length;
    }

    if (!canonical.stream) {
      const toolCallsPayload =
        result.toolCalls.length > 0
          ? result.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            }))
          : undefined;
      const body = {
        id: completionId,
        object: "chat.completion",
        created,
        model: result.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: result.text || (toolCallsPayload ? null : ""),
              ...(toolCallsPayload ? { tool_calls: toolCallsPayload } : {}),
            },
            finish_reason: result.stopReason,
          },
        ],
        usage: {
          prompt_tokens: result.inputTokens,
          completion_tokens: result.outputTokens,
          total_tokens: result.inputTokens + result.outputTokens,
        },
      };
      const json = JSON.stringify(body, null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(json, "utf8"),
        "Cache-Control": "no-store",
      });
      res.end(json);
      return;
    }

    if (toolsActive && result.text) {
      writeSse({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: result.model,
        choices: [{ index: 0, delta: { content: result.text }, finish_reason: null }],
      });
    }

    if (result.toolCalls.length > 0) {
      for (let i = 0; i < result.toolCalls.length; i += 1) {
        const tc = result.toolCalls[i]!;
        writeSse({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: result.model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: i,
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.arguments),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
    }

    writeSse({
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: result.model,
      choices: [{ index: 0, delta: {}, finish_reason: result.stopReason }],
    });

    if (includeUsage) {
      writeSse({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: result.model,
        choices: [],
        usage: {
          prompt_tokens: result.inputTokens,
          completion_tokens: result.outputTokens,
          total_tokens: result.inputTokens + result.outputTokens,
        },
      });
    }

    if (!res.writableEnded && !res.destroyed) {
      res.write("data: [DONE]\n\n");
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
      writeSse({
        error: {
          message: bridgeErr.message,
          type: openAiErrorType(bridgeErr.code),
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
      sendOpenAiError(res, bridgeErr);
    }
  } finally {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
    }
  }
}
