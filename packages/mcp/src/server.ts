import {
  JSON_RPC_ERROR,
  MCP_SERVER_INFO,
  isRecord,
  negotiateProtocolVersion,
  requestKey,
} from "./protocol.js";
import type {
  JsonRpcErrorResponse,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcSuccessResponse,
  ProgressToken,
} from "./protocol.js";
import { MCP_TOOLS, callMcpTool } from "./tools.js";

export interface McpServerOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  url?: string;
  token?: string;
  autoStart?: boolean;
}

export interface McpServerHandle {
  readonly closed: Promise<void>;
  close(): void;
}

function defaultAutoStart(env: NodeJS.ProcessEnv): boolean {
  const val = env.GEMINI_BRIDGE_AUTO_START?.trim().toLowerCase();
  return val !== "0" && val !== "false" && val !== "no";
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function extractProgressToken(params: unknown): ProgressToken | undefined {
  if (!isRecord(params) || !isRecord(params._meta)) {
    return undefined;
  }
  const token = params._meta.progressToken;
  if (typeof token === "string" || (typeof token === "number" && Number.isFinite(token))) {
    return token;
  }
  return undefined;
}

export function createMcpServer(options: McpServerOptions): McpServerHandle {
  const env = options.env ?? process.env;
  const autoStart = options.autoStart ?? defaultAutoStart(env);
  const inFlight = new Map<string, AbortController>();
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  let isClosed = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  // Never emit logs to output; stdio stdout is reserved strictly for JSON-RPC frames.
  const writeMessage = (msg: JsonRpcSuccessResponse | JsonRpcErrorResponse | JsonRpcNotification) => {
    if (isClosed) {
      return;
    }
    options.output.write(`${JSON.stringify(msg)}\n`);
  };

  const sendResult = (id: JsonRpcId, result: unknown) => {
    writeMessage({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id: JsonRpcId | null, code: number, message: string, data?: unknown) => {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    });
  };

  const sendProgress = (progressToken: ProgressToken, progress: number, message: string) => {
    writeMessage({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken, progress, message },
    });
  };

  const handleCancellation = (params: unknown) => {
    if (!isRecord(params) || !isValidId(params.requestId)) {
      return;
    }
    const key = requestKey(params.requestId);
    const controller = inFlight.get(key);
    if (controller) {
      controller.abort();
    }
  };

  const handleToolCall = (id: JsonRpcId, params: unknown) => {
    if (!isRecord(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
      sendError(id, JSON_RPC_ERROR.INVALID_PARAMS, "tools/call requires a non-empty string `name`.");
      return;
    }

    const key = requestKey(id);
    const controller = new AbortController();
    inFlight.set(key, controller);
    const progressToken = extractProgressToken(params);

    // Run asynchronously without awaiting in the input loop so notifications/cancelled and ping stay responsive.
    void callMcpTool(params.name, params.arguments, {
      env,
      homeDir: options.homeDir,
      url: options.url,
      token: options.token,
      autoStart,
      signal: controller.signal,
      onProgress:
        progressToken !== undefined
          ? (progress, message) => sendProgress(progressToken, progress, message)
          : undefined,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          sendResult(id, result);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : String(err);
          sendError(id, JSON_RPC_ERROR.INTERNAL_ERROR, message);
        }
      })
      .finally(() => {
        inFlight.delete(key);
      });
  };

  const handleMessage = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, JSON_RPC_ERROR.PARSE_ERROR, "Invalid JSON.");
      return;
    }

    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      const id = isRecord(parsed) && isValidId(parsed.id) ? parsed.id : null;
      sendError(id, JSON_RPC_ERROR.INVALID_REQUEST, "Invalid JSON-RPC 2.0 message.");
      return;
    }

    const msg = parsed as unknown as JsonRpcMessage;
    const method = msg.method!;
    const hasId = isValidId(msg.id);

    if (method === "notifications/initialized" || method === "initialized") {
      return;
    }
    if (method === "notifications/cancelled") {
      handleCancellation(msg.params);
      return;
    }

    if (!hasId) {
      // Ignore unknown notifications per JSON-RPC 2.0.
      return;
    }
    const id = msg.id!;

    switch (method) {
      case "initialize": {
        const requestedVersion = isRecord(msg.params) ? msg.params.protocolVersion : undefined;
        sendResult(id, {
          protocolVersion: negotiateProtocolVersion(requestedVersion),
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
        });
        return;
      }
      case "ping":
        sendResult(id, {});
        return;
      case "tools/list":
        sendResult(id, { tools: MCP_TOOLS });
        return;
      case "tools/call":
        handleToolCall(id, msg.params);
        return;
      default:
        sendError(id, JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      handleMessage(line);
    }
  };

  const shutdown = () => {
    if (isClosed) {
      return;
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const trailing = buffer;
      buffer = "";
      handleMessage(trailing);
    }
    isClosed = true;
    for (const controller of inFlight.values()) {
      controller.abort();
    }
    inFlight.clear();
    options.input.off("data", onData);
    options.input.off("end", shutdown);
    options.input.off("close", shutdown);
    resolveClosed();
  };

  options.input.on("data", onData);
  options.input.on("end", shutdown);
  options.input.on("close", shutdown);

  return {
    closed,
    close: shutdown,
  };
}
