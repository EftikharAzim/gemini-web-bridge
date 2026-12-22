import { BridgeError } from "@gemini-web-bridge/shared";
import type {
  BridgeStatus,
  ConversationMode,
  ErrorResponse,
  ModelsResult,
  PromptResult,
  PromptStreamEvent,
  ThinkingLevel,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
import {
  composePromptWithContext,
  getSession,
  readFileAttachment,
  readToken,
  resolveServerUrl,
  upsertSession,
} from "@gemini-web-bridge/shared/node";

export interface GeminiClientOptions {
  url?: string;
  token?: string;
  homeDir?: string;
  fetch?: typeof globalThis.fetch;
  env?: NodeJS.ProcessEnv;
}

export interface PromptOptions {
  prompt?: string;
  stdin?: string;
  files?: string[];
  mode?: ConversationMode;
  conversationId?: string;
  session?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  firstTokenTimeoutMs?: number;
  totalTimeoutMs?: number;
  settleMs?: number;
  signal?: AbortSignal;
}

export interface GeminiWebClient {
  readonly url: string;
  health(signal?: AbortSignal): Promise<{ ok: true }>;
  status(signal?: AbortSignal): Promise<BridgeStatus>;
  checkUi(options?: AbortSignal | { inspectMenu?: boolean; signal?: AbortSignal }): Promise<UiCheckResult>;
  listModels(signal?: AbortSignal): Promise<ModelsResult>;
  shutdown(signal?: AbortSignal): Promise<{ ok: true; shuttingDown: true }>;
  prompt(input: string | PromptOptions): Promise<PromptResult>;
  promptStream(
    input: string | PromptOptions,
  ): AsyncGenerator<PromptStreamEvent, PromptResult, void>;
}

function normalizePromptOptions(input: string | PromptOptions): PromptOptions {
  if (typeof input === "string") {
    return { prompt: input };
  }
  return input;
}

export function createClient(options: GeminiClientOptions = {}): GeminiWebClient {
  const env = options.env ?? process.env;
  const baseUrl = resolveServerUrl(options.url, env);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const getToken = (): string => {
    if (options.token && options.token.trim().length > 0) {
      return options.token.trim();
    }
    const resolved = readToken({ homeDir: options.homeDir, env });
    if (!resolved) {
      throw new BridgeError(
        "UNAUTHORIZED",
        "No bridge token found. Run `gemini-web serve` or `gemini-web token` first.",
      );
    }
    return resolved;
  };

  const buildRequestBody = (
    input: string | PromptOptions,
    stream: boolean,
  ): { body: Record<string, unknown>; sessionName?: string; signal?: AbortSignal } => {
    const opts = normalizePromptOptions(input);
    const attachments = (opts.files ?? []).map((filePath) => readFileAttachment(filePath));
    const hasContext = attachments.length > 0 || opts.stdin !== undefined;
    const promptText = hasContext
      ? composePromptWithContext({
          instruction: opts.prompt,
          stdin: opts.stdin,
          files: attachments,
        })
      : (opts.prompt ?? "");

    if (promptText.trim().length === 0) {
      throw new BridgeError("INVALID_REQUEST", "Prompt cannot be empty.");
    }

    let mode: ConversationMode = opts.mode ?? "new";
    let conversationId = opts.conversationId;

    if (opts.session && !conversationId && opts.mode !== "new") {
      const existing = getSession(opts.session, { homeDir: options.homeDir, env });
      if (existing) {
        mode = "reuse";
        conversationId = existing.conversationId;
      }
    }
    if (conversationId) {
      mode = "reuse";
    }

    const body: Record<string, unknown> = {
      prompt: promptText,
      mode,
    };
    if (conversationId) {
      body.conversationId = conversationId;
    }
    if (opts.model) {
      body.model = opts.model;
    }
    if (opts.thinkingLevel) {
      body.thinkingLevel = opts.thinkingLevel;
    }
    if (stream) {
      body.stream = true;
    }
    if (opts.firstTokenTimeoutMs !== undefined) {
      body.firstTokenTimeoutMs = opts.firstTokenTimeoutMs;
    }
    if (opts.totalTimeoutMs !== undefined) {
      body.totalTimeoutMs = opts.totalTimeoutMs;
    }
    if (opts.settleMs !== undefined) {
      body.settleMs = opts.settleMs;
    }

    return { body, sessionName: opts.session, signal: opts.signal };
  };

  const recordSessionIfNeeded = (sessionName: string | undefined, result: PromptResult): void => {
    if (!sessionName || !result.conversationId) {
      return;
    }
    upsertSession(
      sessionName,
      {
        conversationId: result.conversationId,
        model: result.model ?? null,
        thinkingLevel: result.thinkingLevel ?? null,
        incrementTurns: true,
      },
      { homeDir: options.homeDir, env },
    );
  };

  const requestRaw = async (
    routePath: string,
    init: RequestInit,
    requireAuth: boolean,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (requireAuth) {
      headers.set("Authorization", `Bearer ${getToken()}`);
    }

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${routePath}`, {
        ...init,
        headers,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new BridgeError("GENERATION_ABORTED", "Request cancelled.");
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new BridgeError(
        "EXTENSION_DISCONNECTED",
        `Could not reach bridge server at ${baseUrl}: ${detail}`,
        { hint: "Start the local server with `gemini-web serve` and retry." },
      );
    }

    return response;
  };

  const requestJson = async <T>(
    routePath: string,
    init: RequestInit,
    requireAuth: boolean,
    signal?: AbortSignal,
  ): Promise<T> => {
    const response = await requestRaw(routePath, init, requireAuth, signal);
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new BridgeError(
        "INTERNAL_ERROR",
        `Bridge server returned non-JSON response (HTTP ${response.status}).`,
      );
    }

    if (!response.ok) {
      const maybeErr = data as Partial<ErrorResponse>;
      if (maybeErr?.error && typeof maybeErr.error.code === "string") {
        throw BridgeError.fromSerialized(maybeErr.error);
      }
      throw new BridgeError(
        "INTERNAL_ERROR",
        `Bridge server returned HTTP ${response.status}.`,
      );
    }

    return data as T;
  };

  return {
    url: baseUrl,

    health(signal?: AbortSignal): Promise<{ ok: true }> {
      return requestJson<{ ok: true }>("/health", { method: "GET" }, false, signal);
    },

    status(signal?: AbortSignal): Promise<BridgeStatus> {
      return requestJson<BridgeStatus>("/v1/status", { method: "GET" }, true, signal);
    },

    checkUi(
      options?: AbortSignal | { inspectMenu?: boolean; signal?: AbortSignal },
    ): Promise<UiCheckResult> {
      const isSignal = options instanceof AbortSignal;
      const signal = isSignal ? options : options?.signal;
      const inspectMenu = !isSignal && options?.inspectMenu === true;
      const route = inspectMenu ? "/v1/check-ui?menu=1" : "/v1/check-ui";
      return requestJson<UiCheckResult>(route, { method: "POST" }, true, signal);
    },

    listModels(signal?: AbortSignal): Promise<ModelsResult> {
      return requestJson<ModelsResult>("/v1/models", { method: "GET" }, true, signal);
    },

    shutdown(signal?: AbortSignal): Promise<{ ok: true; shuttingDown: true }> {
      return requestJson<{ ok: true; shuttingDown: true }>(
        "/v1/shutdown",
        { method: "POST" },
        true,
        signal,
      );
    },

    async prompt(input: string | PromptOptions): Promise<PromptResult> {
      const { body, sessionName, signal } = buildRequestBody(input, false);
      const result = await requestJson<PromptResult>(
        "/v1/prompt",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        true,
        signal,
      );
      recordSessionIfNeeded(sessionName, result);
      return result;
    },

    async *promptStream(
      input: string | PromptOptions,
    ): AsyncGenerator<PromptStreamEvent, PromptResult, void> {
      const { body, sessionName, signal } = buildRequestBody(input, true);
      const response = await requestRaw(
        "/v1/prompt",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        true,
        signal,
      );

      if (!response.ok) {
        const text = await response.text();
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          throw new BridgeError(
            "INTERNAL_ERROR",
            `Bridge server returned non-JSON response (HTTP ${response.status}).`,
          );
        }
        const maybeErr = data as Partial<ErrorResponse>;
        if (maybeErr?.error && typeof maybeErr.error.code === "string") {
          throw BridgeError.fromSerialized(maybeErr.error);
        }
        throw new BridgeError(
          "INTERNAL_ERROR",
          `Bridge server returned HTTP ${response.status}.`,
        );
      }

      if (!response.body) {
        throw new BridgeError("INTERNAL_ERROR", "Streaming response body was empty.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf8");
      let buffer = "";
      let finalResult: PromptResult | null = null;
      let streamDone = false;

      try {
        while (true) {
          let readChunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            readChunk = await reader.read();
          } catch (err) {
            if (signal?.aborted) {
              throw new BridgeError("GENERATION_ABORTED", "Request cancelled.");
            }
            if (err instanceof BridgeError) {
              throw err;
            }
            const detail = err instanceof Error ? err.message : String(err);
            throw new BridgeError(
              "EXTENSION_DISCONNECTED",
              `Stream connection to bridge server interrupted: ${detail}`,
            );
          }

          if (readChunk.done) {
            streamDone = true;
            break;
          }

          buffer += decoder.decode(readChunk.value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) {
              continue;
            }
            const event = JSON.parse(line) as PromptStreamEvent;
            yield event;
            if (event.type === "error") {
              throw BridgeError.fromSerialized(event.error);
            }
            if (event.type === "result") {
              finalResult = event.result;
              recordSessionIfNeeded(sessionName, event.result);
            }
          }
        }

        buffer += decoder.decode();
        const trailing = buffer.trim();
        if (trailing.length > 0) {
          const event = JSON.parse(trailing) as PromptStreamEvent;
          yield event;
          if (event.type === "error") {
            throw BridgeError.fromSerialized(event.error);
          }
          if (event.type === "result") {
            finalResult = event.result;
            recordSessionIfNeeded(sessionName, event.result);
          }
        }
      } finally {
        if (!streamDone) {
          // Cancel unread HTTP body on early consumer break/error so server sees socket close and cancels generation.
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }

      if (!finalResult) {
        throw new BridgeError(
          "EXTENSION_DISCONNECTED",
          "Streaming response ended before a final result was received.",
        );
      }

      return finalResult;
    },
  };
}
