import type http from "node:http";
import { BridgeError } from "@gemini-web-bridge/shared";
import {
  handleAnthropicCountTokens,
  handleAnthropicMessages,
  sendAnthropicError,
} from "./anthropic.js";
import {
  handleOpenAiChatCompletions,
  handleOpenAiModels,
  sendOpenAiError,
} from "./openai-chat.js";
import { handleOpenAiResponses } from "./openai-responses.js";
import { ThreadCache } from "./tool-bridge.js";
import type { BridgeTurnRunner, ProxyDependencies, ProxyRequestMeta } from "./types.js";

export interface ProxyRouterOptions {
  runTurn: BridgeTurnRunner;
  listModels: ProxyDependencies["listModels"];
  isExtensionConnected?: () => boolean;
  readJsonBody: (req: http.IncomingMessage) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
  defaultModel?: string;
  keepaliveMs?: number;
  maxPromptChars?: number;
}

export interface ProxyRouter {
  canHandle(pathname: string): boolean;
  handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL,
    meta?: ProxyRequestMeta,
  ): Promise<void>;
}

export function createProxyRouter(options: ProxyRouterOptions): ProxyRouter {
  const deps: ProxyDependencies = {
    runTurn: options.runTurn,
    listModels: options.listModels,
    isExtensionConnected: options.isExtensionConnected,
    env: options.env ?? process.env,
    defaultModel: options.defaultModel,
    keepaliveMs: options.keepaliveMs ?? 5_000,
    maxPromptChars: options.maxPromptChars ?? 200_000,
    threadCache: new ThreadCache(),
  };

  const canHandle = (pathname: string): boolean =>
    pathname.startsWith("/openai/") || pathname.startsWith("/anthropic/");

  const handle = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL,
    meta?: ProxyRequestMeta,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = parsedUrl.pathname;
    const isAnthropic = pathname.startsWith("/anthropic/");
    const sendErr = isAnthropic ? sendAnthropicError : sendOpenAiError;

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on("close", onClose);

    try {
      if (method === "GET" && pathname === "/openai/v1/models") {
        await handleOpenAiModels(res, deps, abortController.signal, meta);
        return;
      }

      if (method === "POST" && pathname === "/openai/v1/chat/completions") {
        const body = await options.readJsonBody(req);
        await handleOpenAiChatCompletions(body, res, deps, abortController.signal, meta);
        return;
      }

      if (method === "POST" && pathname === "/openai/v1/responses") {
        const body = await options.readJsonBody(req);
        await handleOpenAiResponses(body, res, deps, abortController.signal, meta);
        return;
      }

      if (method === "POST" && pathname === "/anthropic/v1/messages/count_tokens") {
        const body = await options.readJsonBody(req);
        handleAnthropicCountTokens(body, res, meta);
        return;
      }

      if (method === "POST" && pathname === "/anthropic/v1/messages") {
        const body = await options.readJsonBody(req);
        await handleAnthropicMessages(body, res, deps, abortController.signal, meta);
        return;
      }

      if (meta) {
        meta.errorCode = "INVALID_REQUEST";
      }
      sendErr(res, new BridgeError("INVALID_REQUEST", `Route not found: ${method} ${pathname}`));
    } catch (err) {
      const bridgeErr =
        err instanceof BridgeError
          ? err
          : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
      if (meta) {
        meta.errorCode = bridgeErr.code;
      }
      sendErr(res, bridgeErr);
    } finally {
      res.off("close", onClose);
    }
  };

  return { canHandle, handle };
}

export * from "./anthropic.js";
export * from "./openai-chat.js";
export * from "./openai-responses.js";
export * from "./tool-bridge.js";
export * from "./types.js";
