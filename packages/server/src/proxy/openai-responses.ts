import crypto from "node:crypto";
import type http from "node:http";
import { BridgeError } from "@gemini-web-bridge/shared";
import { getProxyErrorStatus, sendOpenAiError } from "./openai-chat.js";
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

function extractText(content: unknown): string {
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
    } else if (
      isRecord(part) &&
      (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function parseArguments(raw: unknown): Record<string, unknown> {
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

function parseResponsesRequest(raw: unknown): CanonicalRequest {
  if (!isRecord(raw)) {
    throw new BridgeError("INVALID_REQUEST", "Request body must be a JSON object.");
  }

  const systemParts: string[] = [];
  if (typeof raw.instructions === "string" && raw.instructions.trim().length > 0) {
    systemParts.push(raw.instructions.trim());
  }

  const messages: CanonicalMessage[] = [];
  const toolNameByCallId = new Map<string, string>();

  if (typeof raw.input === "string") {
    if (raw.input.trim().length === 0) {
      throw new BridgeError("INVALID_REQUEST", "`input` cannot be empty.");
    }
    messages.push({ role: "user", text: raw.input });
  } else if (Array.isArray(raw.input)) {
    for (const item of raw.input) {
      if (typeof item === "string") {
        messages.push({ role: "user", text: item });
        continue;
      }
      if (!isRecord(item)) {
        continue;
      }

      if (item.type === "function_call") {
        const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "call_unknown";
        const name = typeof item.name === "string" ? item.name : "";
        if (!name) {
          continue;
        }
        toolNameByCallId.set(callId, name);
        const call: CanonicalToolCall = {
          id: callId,
          name,
          arguments: parseArguments(item.arguments),
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.toolCalls = [...(prev.toolCalls ?? []), call];
        } else {
          messages.push({ role: "assistant", toolCalls: [call] });
        }
        continue;
      }

      if (item.type === "function_call_output") {
        const callId = typeof item.call_id === "string" ? item.call_id : "call_unknown";
        const output =
          typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
        const name = toolNameByCallId.get(callId);
        const result = {
          toolCallId: callId,
          ...(name ? { name } : {}),
          content: output,
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "tool") {
          prev.toolResults = [...(prev.toolResults ?? []), result];
        } else {
          messages.push({ role: "tool", toolResults: [result] });
        }
        continue;
      }

      // Ignore non-message Responses items without a role (e.g. reasoning summary blocks).
      if (typeof item.role !== "string" && item.type !== undefined && item.type !== "message") {
        continue;
      }

      const role = typeof item.role === "string" ? item.role : "user";
      if (role === "system" || role === "developer") {
        const sysText = extractText(item.content).trim();
        if (sysText) {
          systemParts.push(sysText);
        }
        continue;
      }
      if (role === "assistant") {
        const text = extractText(item.content);
        messages.push({ role: "assistant", ...(text ? { text } : {}) });
        continue;
      }
      messages.push({ role: "user", text: extractText(item.content) });
    }
  } else {
    throw new BridgeError("INVALID_REQUEST", "`input` must be a string or an array of items.");
  }

  if (messages.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "`input` must contain at least one message or item.");
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(raw.tools)) {
    for (const tool of raw.tools) {
      if (!isRecord(tool) || tool.type !== "function") {
        continue;
      }
      // Support both flat Responses schema ({ type: "function", name, ... }) and nested ({ function: { name, ... } }).
      const source = isRecord(tool.function) ? tool.function : tool;
      if (typeof source.name !== "string" || source.name.trim().length === 0) {
        continue;
      }
      tools.push({
        name: source.name.trim(),
        description: typeof source.description === "string" ? source.description : "",
        parameters: isRecord(source.parameters)
          ? source.parameters
          : { type: "object", properties: {} },
      });
    }
  }

  let toolChoice: CanonicalToolChoice = "auto";
  if (raw.tool_choice === "none" || raw.tool_choice === "auto" || raw.tool_choice === "required") {
    toolChoice = raw.tool_choice;
  } else if (isRecord(raw.tool_choice) && raw.tool_choice.type === "function") {
    const name =
      typeof raw.tool_choice.name === "string"
        ? raw.tool_choice.name
        : isRecord(raw.tool_choice.function) && typeof raw.tool_choice.function.name === "string"
          ? raw.tool_choice.function.name
          : undefined;
    if (name) {
      toolChoice = { type: "tool", name };
    }
  }

  const reasoningEffort = isRecord(raw.reasoning) ? raw.reasoning.effort : raw.reasoning_effort;

  return {
    requestedModel: typeof raw.model === "string" ? raw.model : "",
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages,
    tools,
    toolChoice,
    thinkingLevel: mapEffortToThinkingLevel(reasoningEffort),
    maxOutputTokens: typeof raw.max_output_tokens === "number" ? raw.max_output_tokens : undefined,
    stream: raw.stream === true,
  };
}

function buildResponseObject(options: {
  responseId: string;
  createdAt: number;
  status: "in_progress" | "completed" | "failed";
  model: string;
  output: unknown[];
  outputText?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: Record<string, unknown>;
}) {
  const inputTokens = options.inputTokens ?? 0;
  const outputTokens = options.outputTokens ?? 0;
  return {
    id: options.responseId,
    object: "response",
    created_at: options.createdAt,
    status: options.status,
    model: options.model,
    output: options.output,
    ...(options.outputText !== undefined ? { output_text: options.outputText } : {}),
    ...(options.status === "completed"
      ? {
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        }
      : {}),
    ...(options.error ? { error: options.error } : {}),
  };
}

export async function handleOpenAiResponses(
  rawBody: unknown,
  res: http.ServerResponse,
  deps: ProxyDependencies,
  signal?: AbortSignal,
  meta?: ProxyRequestMeta,
): Promise<void> {
  let canonical: CanonicalRequest;
  try {
    canonical = parseResponsesRequest(rawBody);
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

  const responseId = `resp_${crypto.randomBytes(8).toString("hex")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const toolsActive = canonical.tools.length > 0 && canonical.toolChoice !== "none";
  const initialModel = canonical.requestedModel || "gemini-web";

  let sequenceNumber = 0;
  const sendEvent = (eventType: string, data: Record<string, unknown>) => {
    if (!res.writableEnded && !res.destroyed) {
      sequenceNumber += 1;
      res.write(`event: ${eventType}\ndata: ${JSON.stringify({ type: eventType, sequence_number: sequenceNumber, ...data })}\n\n`);
    }
  };

  let sseStarted = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let liveMsgItemId: string | null = null;
  let liveOutputIndex = 0;
  let liveTextAccum = "";

  const ensureLiveTextItemStarted = () => {
    if (liveMsgItemId !== null) {
      return;
    }
    liveMsgItemId = `msg_${crypto.randomBytes(6).toString("hex")}`;
    sendEvent("response.output_item.added", {
      output_index: liveOutputIndex,
      item: {
        id: liveMsgItemId,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    });
    sendEvent("response.content_part.added", {
      item_id: liveMsgItemId,
      output_index: liveOutputIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  };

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
      const baseResp = buildResponseObject({
        responseId,
        createdAt,
        status: "in_progress",
        model: initialModel,
        output: [],
      });
      sendEvent("response.created", { response: baseResp });
      sendEvent("response.in_progress", { response: baseResp });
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
              ensureLiveTextItemStarted();
              liveTextAccum += delta;
              sendEvent("response.output_text.delta", {
                item_id: liveMsgItemId,
                output_index: liveOutputIndex,
                content_index: 0,
                delta,
              });
            }
          : undefined,
    });
    if (meta) {
      meta.model = result.model;
      meta.toolCalls = result.toolCalls.length;
    }

    const outputItems: Array<Record<string, unknown>> = [];
    const msgItemId = liveMsgItemId ?? `msg_${crypto.randomBytes(6).toString("hex")}`;
    const shouldEmitMessage = result.text.length > 0 || result.toolCalls.length === 0;

    if (shouldEmitMessage) {
      outputItems.push({
        id: msgItemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: result.text, annotations: [] }],
      });
    }

    const fnItems = result.toolCalls.map((tc) => ({
      id: `fc_${crypto.randomBytes(6).toString("hex")}`,
      type: "function_call",
      call_id: tc.id,
      name: tc.name,
      arguments: JSON.stringify(tc.arguments),
      status: "completed",
    }));
    outputItems.push(...fnItems);

    const finalResponse = buildResponseObject({
      responseId,
      createdAt,
      status: "completed",
      model: result.model,
      output: outputItems,
      outputText: result.text,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    });

    if (!canonical.stream) {
      const json = JSON.stringify(finalResponse, null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(json, "utf8"),
        "Cache-Control": "no-store",
      });
      res.end(json);
      return;
    }

    let outputIndex = 0;
    if (shouldEmitMessage) {
      if (liveMsgItemId === null) {
        sendEvent("response.output_item.added", {
          output_index: outputIndex,
          item: {
            id: msgItemId,
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        });
        sendEvent("response.content_part.added", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        if (result.text) {
          sendEvent("response.output_text.delta", {
            item_id: msgItemId,
            output_index: outputIndex,
            content_index: 0,
            delta: result.text,
          });
        }
      } else if (result.text.length > liveTextAccum.length && result.text.startsWith(liveTextAccum)) {
        sendEvent("response.output_text.delta", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          delta: result.text.slice(liveTextAccum.length),
        });
      }
      const part = { type: "output_text", text: result.text, annotations: [] };
      sendEvent("response.output_text.done", {
        item_id: msgItemId,
        output_index: outputIndex,
        content_index: 0,
        text: result.text,
      });
      sendEvent("response.content_part.done", {
        item_id: msgItemId,
        output_index: outputIndex,
        content_index: 0,
        part,
      });
      sendEvent("response.output_item.done", {
        output_index: outputIndex,
        item: outputItems[outputIndex],
      });
      outputIndex += 1;
    }

    for (const fcItem of fnItems) {
      sendEvent("response.output_item.added", {
        output_index: outputIndex,
        item: { ...fcItem, arguments: "", status: "in_progress" },
      });
      sendEvent("response.function_call_arguments.delta", {
        item_id: fcItem.id,
        output_index: outputIndex,
        delta: fcItem.arguments,
      });
      sendEvent("response.function_call_arguments.done", {
        item_id: fcItem.id,
        output_index: outputIndex,
        arguments: fcItem.arguments,
      });
      sendEvent("response.output_item.done", {
        output_index: outputIndex,
        item: fcItem,
      });
      outputIndex += 1;
    }

    sendEvent("response.completed", { response: finalResponse });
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
      sendEvent("response.failed", {
        response: buildResponseObject({
          responseId,
          createdAt,
          status: "failed",
          model: initialModel,
          output: [],
          error: {
            code: bridgeErr.code,
            message: bridgeErr.message,
            hint: bridgeErr.hint,
            retryable: bridgeErr.retryable,
            requires_human_action: bridgeErr.requiresHumanAction,
            http_status: getProxyErrorStatus(bridgeErr),
          },
        }),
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
