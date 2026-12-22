import type http from "node:http";
import type { Duplex } from "node:stream";
import {
  BridgeError,
  DEFAULT_WS_PATH,
  HELLO_TIMEOUT_MS,
  PROTOCOL_VERSION,
  isExtensionMessage,
} from "@gemini-web-bridge/shared";
import type {
  DiagnosticSnapshot,
  ExtensionPromptPayload,
  ExtensionPromptResultPayload,
  ModelsResult,
  ServerToExtensionMessage,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
import { WebSocket, WebSocketServer } from "ws";
import { verifyRawToken } from "./auth.js";

export interface PromptChunkPayload {
  delta: string;
  markdown: string;
  text: string;
}

interface PendingPrompt {
  kind: "prompt";
  resolve: (value: ExtensionPromptResultPayload) => void;
  reject: (err: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  onChunk?: (chunk: PromptChunkPayload) => void;
}

interface PendingUiCheck {
  kind: "ui_check";
  resolve: (value: UiCheckResult) => void;
  reject: (err: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface PendingModels {
  kind: "models";
  resolve: (value: ModelsResult) => void;
  reject: (err: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
}

type PendingRequest = PendingPrompt | PendingUiCheck | PendingModels;

export interface ExtensionHubOptions {
  token: string;
  wsPath?: string;
  allowTestOrigin?: boolean;
  onDiagnostic?: (requestId: string, snapshot: DiagnosticSnapshot) => string;
  helloTimeoutMs?: number;
}

export class ExtensionHub {
  private readonly wss: WebSocketServer;
  private readonly token: string;
  private readonly wsPath: string;
  private readonly allowTestOrigin: boolean;
  private readonly helloTimeoutMs: number;
  private readonly onDiagnostic?: (requestId: string, snapshot: DiagnosticSnapshot) => string;

  private activeSocket: WebSocket | null = null;
  private extensionVersion: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: ExtensionHubOptions) {
    this.token = options.token;
    this.wsPath = options.wsPath ?? DEFAULT_WS_PATH;
    this.allowTestOrigin = options.allowTestOrigin ?? false;
    this.helloTimeoutMs = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
    this.onDiagnostic = options.onDiagnostic;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  get connected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  getStatus(): {
    connected: boolean;
    extensionVersion: string | null;
    lastHeartbeatAt: string | null;
  } {
    return {
      connected: this.connected,
      extensionVersion: this.connected ? this.extensionVersion : null,
      lastHeartbeatAt: this.lastHeartbeatAt,
    };
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (pathname !== this.wsPath) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    const isAllowedOrigin =
      typeof origin === "string" &&
      (origin.startsWith("chrome-extension://") ||
        (this.allowTestOrigin && origin === "http://127.0.0.1"));

    if (!isAllowedOrigin) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req);
    });
  }

  private send(ws: WebSocket, message: ServerToExtensionMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private handleConnection(ws: WebSocket): void {
    let authenticated = false;

    const helloTimer = setTimeout(() => {
      if (!authenticated) {
        ws.close(4001, "Hello handshake timeout");
      }
    }, this.helloTimeoutMs);

    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString("utf8"));
      } catch {
        ws.close(4002, "Invalid JSON");
        return;
      }

      if (!isExtensionMessage(parsed)) {
        if (!authenticated) {
          ws.close(4002, "Invalid handshake message");
        }
        return;
      }

      if (!authenticated) {
        if (parsed.type !== "hello") {
          ws.close(4001, "Expected hello message");
          return;
        }
        if (parsed.protocolVersion !== PROTOCOL_VERSION) {
          ws.close(4003, `Protocol version mismatch (expected ${PROTOCOL_VERSION})`);
          return;
        }
        if (!verifyRawToken(parsed.token, this.token)) {
          ws.close(4001, "Invalid bridge token");
          return;
        }

        clearTimeout(helloTimer);
        authenticated = true;

        if (this.activeSocket && this.activeSocket !== ws) {
          this.rejectAllPending(
            new BridgeError(
              "EXTENSION_DISCONNECTED",
              "Extension reconnected with a new session.",
            ),
          );
          try {
            this.activeSocket.close(4000, "Replaced by newer connection");
          } catch {
            // Ignore close errors.
          }
        }

        this.activeSocket = ws;
        this.extensionVersion = parsed.extensionVersion;
        this.lastHeartbeatAt = new Date().toISOString();

        this.send(ws, {
          type: "hello_ack",
          protocolVersion: PROTOCOL_VERSION,
          serverTime: this.lastHeartbeatAt,
        });
        return;
      }

      if (parsed.type === "hello") {
        return;
      }

      this.handleAuthenticatedMessage(ws, parsed);
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.extensionVersion = null;
        this.rejectAllPending(
          new BridgeError(
            "EXTENSION_DISCONNECTED",
            "Chrome extension disconnected while handling the request.",
          ),
        );
      }
    });

    ws.on("error", () => {
      clearTimeout(helloTimer);
    });
  }

  private handleAuthenticatedMessage(
    ws: WebSocket,
    message: Exclude<import("@gemini-web-bridge/shared").ExtensionToServerMessage, { type: "hello" }>,
  ): void {
    switch (message.type) {
      case "ping":
        this.lastHeartbeatAt = new Date().toISOString();
        this.send(ws, { type: "pong", ts: message.ts });
        break;

      case "prompt_chunk": {
        const entry = this.pending.get(message.requestId);
        if (!entry || entry.kind !== "prompt") {
          return;
        }
        entry.onChunk?.({
          delta: message.delta,
          markdown: message.markdown,
          text: message.text,
        });
        break;
      }

      case "prompt_result": {
        const entry = this.pending.get(message.payload.requestId);
        if (!entry || entry.kind !== "prompt") {
          return;
        }
        this.clearPending(message.payload.requestId);
        entry.resolve(message.payload);
        break;
      }

      case "prompt_error": {
        const entry = this.pending.get(message.requestId);
        if (!entry || entry.kind !== "prompt") {
          return;
        }
        this.clearPending(message.requestId);
        const diagnosticPath = message.diagnostic
          ? this.trySaveDiagnostic(message.requestId, message.diagnostic)
          : undefined;
        const err = BridgeError.fromSerialized({
          ...message.error,
          requestId: message.requestId,
          ...(diagnosticPath ? { diagnosticPath } : {}),
        });
        entry.reject(err);
        break;
      }

      case "ui_check_result": {
        const entry = this.pending.get(message.requestId);
        if (!entry || entry.kind !== "ui_check") {
          return;
        }
        this.clearPending(message.requestId);
        const diagnosticPath = message.result.diagnostic
          ? this.trySaveDiagnostic(message.requestId, message.result.diagnostic)
          : undefined;
        const result = diagnosticPath
          ? {
              ...message.result,
              diagnosticPath,
            }
          : message.result;
        entry.resolve(result);
        break;
      }

      case "models_result": {
        const entry = this.pending.get(message.requestId);
        if (!entry || entry.kind !== "models") {
          return;
        }
        this.clearPending(message.requestId);
        entry.resolve(message.result);
        break;
      }

      case "models_error": {
        const entry = this.pending.get(message.requestId);
        if (!entry || entry.kind !== "models") {
          return;
        }
        this.clearPending(message.requestId);
        const diagnosticPath = message.diagnostic
          ? this.trySaveDiagnostic(message.requestId, message.diagnostic)
          : undefined;
        entry.reject(
          BridgeError.fromSerialized({
            ...message.error,
            requestId: message.requestId,
            ...(diagnosticPath ? { diagnosticPath } : {}),
          }),
        );
        break;
      }
    }
  }

  private trySaveDiagnostic(requestId: string, snapshot: DiagnosticSnapshot): string | undefined {
    if (!this.onDiagnostic) {
      return undefined;
    }
    try {
      return this.onDiagnostic(requestId, snapshot);
    } catch {
      // Diagnostic persistence is best-effort; never drop the underlying response/error if disk write fails.
      return undefined;
    }
  }

  private clearPending(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timeout);
    if (entry.kind === "prompt" && entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    this.pending.delete(requestId);
  }

  private rejectAllPending(err: BridgeError): void {
    for (const [requestId, entry] of this.pending.entries()) {
      clearTimeout(entry.timeout);
      if (entry.kind === "prompt" && entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(
        new BridgeError(err.code, err.message, {
          hint: err.hint,
          requestId,
        }),
      );
    }
    this.pending.clear();
  }

  runPrompt(
    payload: ExtensionPromptPayload,
    options?: AbortSignal | { signal?: AbortSignal; onChunk?: (chunk: PromptChunkPayload) => void },
  ): Promise<ExtensionPromptResultPayload> {
    const signal = options instanceof AbortSignal ? options : options?.signal;
    const onChunk = options instanceof AbortSignal ? undefined : options?.onChunk;

    if (!this.connected || !this.activeSocket) {
      return Promise.reject(
        new BridgeError(
          "EXTENSION_DISCONNECTED",
          "Chrome extension is not connected to the bridge server.",
          { requestId: payload.requestId },
        ),
      );
    }

    if (signal?.aborted) {
      return Promise.reject(
        new BridgeError("GENERATION_ABORTED", "Request was cancelled by caller.", {
          requestId: payload.requestId,
        }),
      );
    }

    const ws = this.activeSocket;
    const safetyTimeoutMs = payload.totalTimeoutMs + 15_000;

    return new Promise<ExtensionPromptResultPayload>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(payload.requestId)) {
          return;
        }
        this.clearPending(payload.requestId);
        this.send(ws, {
          type: "cancel_prompt",
          requestId: payload.requestId,
          reason: "server_safety_timeout",
        });
        reject(
          new BridgeError(
            "GENERATION_TIMEOUT",
            `Extension did not respond within safety timeout (${safetyTimeoutMs}ms).`,
            { requestId: payload.requestId },
          ),
        );
      }, safetyTimeoutMs);

      const entry: PendingPrompt = {
        kind: "prompt",
        resolve,
        reject,
        timeout,
        signal,
        onChunk,
      };

      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(payload.requestId)) {
            return;
          }
          this.clearPending(payload.requestId);
          this.send(ws, {
            type: "cancel_prompt",
            requestId: payload.requestId,
            reason: "caller_disconnected",
          });
          reject(
            new BridgeError("GENERATION_ABORTED", "Request was cancelled by caller.", {
              requestId: payload.requestId,
            }),
          );
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(payload.requestId, entry);
      this.send(ws, { type: "run_prompt", payload });
    });
  }

  checkUi(
    requestId: string,
    options?: number | { inspectMenu?: boolean; timeoutMs?: number },
  ): Promise<UiCheckResult> {
    const timeoutMs = typeof options === "number" ? options : (options?.timeoutMs ?? 25_000);
    const inspectMenu = typeof options === "object" ? options?.inspectMenu : undefined;

    if (!this.connected || !this.activeSocket) {
      return Promise.reject(
        new BridgeError(
          "EXTENSION_DISCONNECTED",
          "Chrome extension is not connected to the bridge server.",
          { requestId },
        ),
      );
    }

    const ws = this.activeSocket;
    return new Promise<UiCheckResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(requestId)) {
          return;
        }
        this.clearPending(requestId);
        reject(
          new BridgeError(
            "FIRST_TOKEN_TIMEOUT",
            `UI check timed out after ${timeoutMs}ms.`,
            { requestId },
          ),
        );
      }, timeoutMs);

      this.pending.set(requestId, {
        kind: "ui_check",
        resolve,
        reject,
        timeout,
      });

      this.send(ws, {
        type: "check_ui",
        requestId,
        ...(inspectMenu ? { inspectMenu: true } : {}),
      });
    });
  }

  listModels(requestId: string, timeoutMs = 20_000): Promise<ModelsResult> {
    if (!this.connected || !this.activeSocket) {
      return Promise.reject(
        new BridgeError(
          "EXTENSION_DISCONNECTED",
          "Chrome extension is not connected to the bridge server.",
          { requestId },
        ),
      );
    }

    const ws = this.activeSocket;
    return new Promise<ModelsResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(requestId)) {
          return;
        }
        this.clearPending(requestId);
        reject(
          new BridgeError(
            "FIRST_TOKEN_TIMEOUT",
            `Listing models timed out after ${timeoutMs}ms.`,
            { requestId },
          ),
        );
      }, timeoutMs);

      this.pending.set(requestId, {
        kind: "models",
        resolve,
        reject,
        timeout,
      });

      this.send(ws, { type: "list_models", requestId });
    });
  }

  close(): Promise<void> {
    this.rejectAllPending(
      new BridgeError("EXTENSION_DISCONNECTED", "Bridge server is shutting down."),
    );
    if (this.activeSocket) {
      try {
        this.activeSocket.close(1001, "Server shutting down");
      } catch {
        // Ignore close errors.
      }
      this.activeSocket = null;
    }
    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
