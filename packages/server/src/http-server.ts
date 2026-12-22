import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  BridgeError,
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_SETTLE_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  MAX_REQUEST_BODY_BYTES,
  PROTOCOL_VERSION,
  validatePromptRequest,
} from "@gemini-web-bridge/shared";
import type {
  BridgeStatus,
  ErrorResponse,
  PromptResult,
  PromptStreamEvent,
} from "@gemini-web-bridge/shared";
import {
  formatHostForUrl,
  readOrCreateToken,
  resolveDiagnosticsDir,
} from "@gemini-web-bridge/shared/node";
import { verifyBearerToken, verifyRequestToken } from "./auth.js";
import { saveDiagnosticSnapshot } from "./diagnostics.js";
import { createProxyRouter, sendAnthropicError, sendOpenAiError } from "./proxy/index.js";
import { SerialQueue } from "./queue.js";
import { ExtensionHub } from "./ws-hub.js";

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  token?: string;
  homeDir?: string;
  diagnosticsDir?: string;
  allowTestOrigin?: boolean;
  helloTimeoutMs?: number;
  maxQueueLength?: number;
  queueTimeoutMs?: number;
  proxyKeepaliveMs?: number;
  proxyMaxPromptChars?: number;
  proxyDefaultModel?: string;
  onShutdownRequested?: () => void;
}

export interface BridgeServer {
  readonly token: string;
  readonly tokenPath: string;
  readonly diagnosticsDir: string;
  readonly host: string;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  address(): { host: string; port: number; url: string } | null;
  status(): BridgeStatus;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendError(res: http.ServerResponse, err: BridgeError): void {
  const body: ErrorResponse = { error: err.toJSON() };
  sendJson(res, err.httpStatus, body);
}

function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number,
  allowEmpty = false,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const finishResolve = (value: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err: BridgeError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        finishReject(
          new BridgeError(
            "INVALID_REQUEST",
            `Request body exceeds maximum allowed size (${maxBytes} bytes).`,
          ),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (chunks.length === 0) {
        if (allowEmpty) {
          finishResolve(null);
        } else {
          finishReject(new BridgeError("INVALID_REQUEST", "Request body is empty."));
        }
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        finishResolve(JSON.parse(raw));
      } catch {
        finishReject(new BridgeError("INVALID_REQUEST", "Request body must be valid JSON."));
      }
    };

    const onError = (err: Error) => {
      finishReject(new BridgeError("INVALID_REQUEST", err.message));
    };

    const onClose = () => {
      if (!req.complete) {
        finishReject(
          new BridgeError("INVALID_REQUEST", "Request body stream closed before completion."),
        );
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

export function createBridgeServer(options: BridgeServerOptions = {}): BridgeServer {
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const startedAt = Date.now();

  const tokenInfo = options.token
    ? {
        token: options.token,
        tokenPath: "(provided programmatically)",
      }
    : readOrCreateToken({ homeDir: options.homeDir });

  const diagnosticsDir =
    options.diagnosticsDir ?? resolveDiagnosticsDir(options.homeDir);

  const queue = new SerialQueue({
    maxQueueLength: options.maxQueueLength,
    queueTimeoutMs: options.queueTimeoutMs,
  });
  const hub = new ExtensionHub({
    token: tokenInfo.token,
    allowTestOrigin: options.allowTestOrigin,
    helloTimeoutMs: options.helloTimeoutMs,
    onDiagnostic: (requestId, snapshot) =>
      saveDiagnosticSnapshot(diagnosticsDir, requestId, snapshot),
  });

  const buildStatus = (): BridgeStatus => {
    const ext = hub.getStatus();
    return {
      serverOk: true,
      protocolVersion: PROTOCOL_VERSION,
      extensionConnected: ext.connected,
      extensionVersion: ext.extensionVersion,
      lastHeartbeatAt: ext.lastHeartbeatAt,
      queueLength: queue.queueLength,
      activeRequestId: queue.activeRequestId,
      uptimeMs: Date.now() - startedAt,
    };
  };

  const proxyRouter = createProxyRouter({
    readJsonBody: (req) => readJsonBody(req, MAX_REQUEST_BODY_BYTES),
    isExtensionConnected: () => hub.connected,
    defaultModel: options.proxyDefaultModel,
    keepaliveMs: options.proxyKeepaliveMs,
    maxPromptChars: options.proxyMaxPromptChars,
    listModels: (signal) => {
      const requestId = crypto.randomUUID();
      return queue.enqueue(requestId, () => hub.listModels(requestId), signal);
    },
    runTurn: (args) => {
      const requestId = crypto.randomUUID();
      return queue.enqueue(
        requestId,
        ({ signal }) =>
          hub.runPrompt(
            {
              requestId,
              prompt: args.prompt,
              mode: args.mode,
              ...(args.conversationId ? { conversationId: args.conversationId } : {}),
              ...(args.model ? { model: args.model } : {}),
              ...(args.thinkingLevel ? { thinkingLevel: args.thinkingLevel } : {}),
              ...(args.stream ? { stream: true } : {}),
              firstTokenTimeoutMs: DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
              totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS,
              settleMs: DEFAULT_SETTLE_MS,
            },
            {
              signal,
              onChunk: args.onChunk,
            },
          ),
        args.signal,
      );
    },
  });

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendError(res, new BridgeError("INVALID_REQUEST", "Malformed request URL."));
      return;
    }
    const pathname = parsedUrl.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (proxyRouter.canHandle(pathname)) {
      const isAnthropic = pathname.startsWith("/anthropic/");
      if (!verifyRequestToken(req.headers, tokenInfo.token, isAnthropic)) {
        const authErr = new BridgeError("UNAUTHORIZED", "Missing or invalid bridge token.");
        if (isAnthropic) {
          sendAnthropicError(res, authErr);
        } else {
          sendOpenAiError(res, authErr);
        }
        return;
      }
      await proxyRouter.handle(req, res, parsedUrl);
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, tokenInfo.token)) {
      sendError(
        res,
        new BridgeError("UNAUTHORIZED", "Missing or invalid Bearer token."),
      );
      return;
    }

    if (method === "GET" && pathname === "/v1/status") {
      sendJson(res, 200, buildStatus());
      return;
    }

    if (method === "POST" && pathname === "/v1/check-ui") {
      const requestId = crypto.randomUUID();
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on("close", onClose);
      try {
        let inspectMenu = parsedUrl.searchParams.get("menu") === "1";
        if (!inspectMenu && req.headers["content-type"]?.includes("application/json")) {
          const body = await readJsonBody(req, MAX_REQUEST_BODY_BYTES, true);
          if (body && typeof body === "object" && (body as { inspectMenu?: unknown }).inspectMenu === true) {
            inspectMenu = true;
          }
        }
        // Serialize DOM inspections with prompts so opening/closing the model menu never collides with generation.
        const result = await queue.enqueue(
          requestId,
          () => hub.checkUi(requestId, { inspectMenu }),
          abortController.signal,
        );
        sendJson(res, 200, result);
      } catch (err) {
        const bridgeErr =
          err instanceof BridgeError
            ? err
            : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err), {
                requestId,
              });
        sendError(res, bridgeErr);
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      const requestId = crypto.randomUUID();
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on("close", onClose);
      try {
        const result = await queue.enqueue(
          requestId,
          () => hub.listModels(requestId),
          abortController.signal,
        );
        sendJson(res, 200, result);
      } catch (err) {
        const bridgeErr =
          err instanceof BridgeError
            ? err
            : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err), {
                requestId,
              });
        sendError(res, bridgeErr);
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    if (method === "POST" && pathname === "/v1/shutdown") {
      sendJson(res, 200, { ok: true, shuttingDown: true });
      setTimeout(() => {
        if (options.onShutdownRequested) {
          options.onShutdownRequested();
        } else {
          void bridgeStop();
        }
      }, 25);
      return;
    }

    if (method === "POST" && pathname === "/v1/prompt") {
      const requestId = crypto.randomUUID();
      const requestStartedAt = Date.now();
      const abortController = new AbortController();
      let streamStarted = false;

      const writeEvent = (event: PromptStreamEvent) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`${JSON.stringify(event)}\n`);
        }
      };

      // Wire caller disconnect (e.g., CLI Ctrl+C) to cancel queued or running generation.
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on("close", onClose);

      try {
        const rawBody = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
        const validated = validatePromptRequest(rawBody);
        if (!validated.ok) {
          sendError(res, new BridgeError("INVALID_REQUEST", validated.error, { requestId }));
          return;
        }

        const promptReq = validated.value;
        const wantStream = promptReq.stream === true || parsedUrl.searchParams.get("stream") === "1";

        if (wantStream) {
          streamStarted = true;
          res.writeHead(200, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
          });
          if (queue.activeRequestId !== null || queue.queueLength > 0) {
            writeEvent({ type: "status", phase: "queued" });
          }
        }

        const result = await queue.enqueue<PromptResult>(
          requestId,
          async ({ queueWaitMs, signal }) => {
            if (wantStream) {
              writeEvent({ type: "status", phase: "streaming" });
            }

            const extResult = await hub.runPrompt(
              {
                requestId,
                prompt: promptReq.prompt,
                mode: promptReq.mode,
                ...(promptReq.conversationId ? { conversationId: promptReq.conversationId } : {}),
                ...(promptReq.model ? { model: promptReq.model } : {}),
                ...(promptReq.thinkingLevel ? { thinkingLevel: promptReq.thinkingLevel } : {}),
                ...(wantStream ? { stream: true } : {}),
                firstTokenTimeoutMs: promptReq.firstTokenTimeoutMs,
                totalTimeoutMs: promptReq.totalTimeoutMs,
                settleMs: promptReq.settleMs,
              },
              {
                signal,
                onChunk: wantStream
                  ? (chunk) => {
                      writeEvent({
                        type: "delta",
                        delta: chunk.delta,
                        markdown: chunk.markdown,
                        text: chunk.text,
                      });
                    }
                  : undefined,
              },
            );

            return {
              requestId,
              markdown: extResult.markdown,
              text: extResult.text,
              codeBlocks: extResult.codeBlocks,
              conversationId: extResult.conversationId,
              mode: extResult.mode,
              model: extResult.model ?? null,
              thinkingLevel: extResult.thinkingLevel ?? null,
              timing: {
                queueWaitMs,
                firstTokenMs: extResult.timing.firstTokenMs,
                generationMs: extResult.timing.generationMs,
                totalMs: Date.now() - requestStartedAt,
              },
            };
          },
          abortController.signal,
        );

        if (wantStream) {
          writeEvent({ type: "result", result });
          res.end();
        } else {
          sendJson(res, 200, result);
        }
      } catch (err) {
        const bridgeErr =
          err instanceof BridgeError
            ? err
            : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err), {
                requestId,
              });
        if (streamStarted) {
          writeEvent({ type: "error", error: bridgeErr.toJSON() });
          if (!res.writableEnded) {
            res.end();
          }
        } else {
          sendError(res, bridgeErr);
        }
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    sendError(
      res,
      new BridgeError("INVALID_REQUEST", `Route not found: ${method} ${pathname}`),
    );
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendError(
          res,
          err instanceof BridgeError
            ? err
            : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err)),
        );
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    hub.handleUpgrade(req, socket, head);
  });

  const getAddress = () => {
    const addr = server.address() as AddressInfo | null;
    if (!addr) {
      return null;
    }
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${formatHostForUrl(addr.address)}:${addr.port}`,
    };
  };

  const bridgeStop = async (): Promise<void> => {
    await hub.close();
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
      // Release idle HTTP keep-alive sockets immediately so shutdown does not wait on client pool timeouts.
      server.closeIdleConnections();
    });
  };

  return {
    token: tokenInfo.token,
    tokenPath: tokenInfo.tokenPath,
    diagnosticsDir,
    host,
    start(): Promise<{ host: string; port: number; url: string }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(requestedPort, host, () => {
          server.off("error", reject);
          const addr = getAddress();
          if (!addr) {
            reject(new Error("Server started without a bound address."));
            return;
          }
          resolve(addr);
        });
      });
    },
    stop: bridgeStop,
    address: getAddress,
    status: buildStatus,
  };
}
