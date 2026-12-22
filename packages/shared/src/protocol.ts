import {
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  DEFAULT_SETTLE_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
} from "./config.js";
import type { SerializedBridgeError } from "./errors.js";
import { isBridgeErrorCode } from "./errors.js";

export type ConversationMode = "new" | "reuse";
export type OutputFormat = "markdown" | "text" | "json";
export type ThinkingLevel = "low" | "medium" | "high";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === "low" || value === "medium" || value === "high";
}

export function normalizeThinkingLevel(value: unknown): ThinkingLevel | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return isThinkingLevel(normalized) ? normalized : null;
}

export interface PromptRequest {
  prompt: string;
  mode: ConversationMode;
  conversationId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  stream?: boolean;
  firstTokenTimeoutMs: number;
  totalTimeoutMs: number;
  settleMs: number;
}

export interface ModelOption {
  name: string;
  description: string;
  selected: boolean;
  disabled: boolean;
}

export interface ThinkingLevelOption {
  level: ThinkingLevel;
  label: string;
  selected: boolean;
  disabled: boolean;
}

export interface ModelsResult {
  currentModel: string | null;
  models: ModelOption[];
  currentThinkingLevel?: ThinkingLevel | null;
  thinkingLevels?: ThinkingLevelOption[];
}

export interface CodeBlock {
  language: string;
  code: string;
}

export interface DriverTiming {
  firstTokenMs: number | null;
  generationMs: number;
}

export interface PromptTiming extends DriverTiming {
  queueWaitMs: number;
  totalMs: number;
}

export interface PromptResult {
  requestId: string;
  markdown: string;
  text: string;
  codeBlocks: CodeBlock[];
  conversationId: string | null;
  mode: ConversationMode;
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  timing: PromptTiming;
}

export type StreamStatusPhase =
  | "queued"
  | "navigating"
  | "submitting"
  | "waiting"
  | "streaming"
  | "settling";

export type PromptStreamEvent =
  | {
      type: "status";
      phase: StreamStatusPhase;
    }
  | {
      type: "delta";
      delta: string;
      markdown: string;
      text: string;
    }
  | {
      type: "result";
      result: PromptResult;
    }
  | {
      type: "error";
      error: SerializedBridgeError;
    };

export interface ErrorResponse {
  error: SerializedBridgeError;
}

export interface SelectorCheckItem {
  key: string;
  matched: boolean;
  matchedSelector: string | null;
  count: number;
}

export interface DiagnosticSnapshot {
  capturedAt: string;
  url: string;
  reason: string;
  selectors: Record<string, string | null>;
  htmlExcerpt: string;
}

export interface UiCheckResult {
  ok: boolean;
  url: string | null;
  conversationId: string | null;
  authRequired: boolean;
  challengeRequired: boolean;
  rateLimited: string | null;
  selectors: SelectorCheckItem[];
  selectorsVersion: string;
  error?: string;
  diagnostic?: DiagnosticSnapshot;
  diagnosticPath?: string;
}

export interface BridgeStatus {
  serverOk: true;
  protocolVersion: number;
  extensionConnected: boolean;
  extensionVersion: string | null;
  lastHeartbeatAt: string | null;
  queueLength: number;
  activeRequestId: string | null;
  uptimeMs: number;
}

export interface ExtensionPromptPayload {
  requestId: string;
  prompt: string;
  mode: ConversationMode;
  conversationId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  stream?: boolean;
  firstTokenTimeoutMs: number;
  totalTimeoutMs: number;
  settleMs: number;
}

export interface ExtensionPromptResultPayload {
  requestId: string;
  markdown: string;
  text: string;
  codeBlocks: CodeBlock[];
  conversationId: string | null;
  mode: ConversationMode;
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  timing: DriverTiming;
}

export type ExtensionToServerMessage =
  | {
      type: "hello";
      protocolVersion: number;
      token: string;
      extensionVersion: string;
    }
  | {
      type: "ping";
      ts: number;
    }
  | {
      type: "prompt_chunk";
      requestId: string;
      delta: string;
      markdown: string;
      text: string;
    }
  | {
      type: "prompt_result";
      payload: ExtensionPromptResultPayload;
    }
  | {
      type: "prompt_error";
      requestId: string;
      error: SerializedBridgeError;
      diagnostic?: DiagnosticSnapshot;
    }
  | {
      type: "ui_check_result";
      requestId: string;
      result: UiCheckResult;
    }
  | {
      type: "models_result";
      requestId: string;
      result: ModelsResult;
    }
  | {
      type: "models_error";
      requestId: string;
      error: SerializedBridgeError;
      diagnostic?: DiagnosticSnapshot;
    };

export type ServerToExtensionMessage =
  | {
      type: "hello_ack";
      protocolVersion: number;
      serverTime: string;
    }
  | {
      type: "pong";
      ts: number;
    }
  | {
      type: "run_prompt";
      payload: ExtensionPromptPayload;
    }
  | {
      type: "cancel_prompt";
      requestId: string;
      reason: string;
    }
  | {
      type: "check_ui";
      requestId: string;
      inspectMenu?: boolean;
    }
  | {
      type: "list_models";
      requestId: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isNonNegativeFiniteInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}

export function isConversationMode(value: unknown): value is ConversationMode {
  return value === "new" || value === "reuse";
}

export function isOutputFormat(value: unknown): value is OutputFormat {
  return value === "markdown" || value === "text" || value === "json";
}

export function validatePromptRequest(
  raw: unknown,
): { ok: true; value: PromptRequest } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }

  if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
    return { ok: false, error: "`prompt` must be a non-empty string." };
  }

  const modeRaw = raw.mode === undefined ? "new" : raw.mode;
  if (!isConversationMode(modeRaw)) {
    return { ok: false, error: '`mode` must be "new" or "reuse".' };
  }

  let conversationId: string | undefined;
  if (raw.conversationId !== undefined) {
    if (typeof raw.conversationId !== "string" || raw.conversationId.trim().length === 0) {
      return { ok: false, error: "`conversationId` must be a non-empty string when provided." };
    }
    const trimmed = raw.conversationId.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(trimmed)) {
      return {
        ok: false,
        error: "`conversationId` may only contain letters, numbers, hyphens, and underscores.",
      };
    }
    conversationId = trimmed;
  }

  let model: string | undefined;
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
      return { ok: false, error: "`model` must be a non-empty string when provided." };
    }
    const trimmedModel = raw.model.trim();
    if (trimmedModel.length > 128) {
      return { ok: false, error: "`model` must be at most 128 characters." };
    }
    model = trimmedModel;
  }

  let thinkingLevel: ThinkingLevel | undefined;
  if (raw.thinkingLevel !== undefined) {
    const normalized = normalizeThinkingLevel(raw.thinkingLevel);
    if (!normalized) {
      return {
        ok: false,
        error: '`thinkingLevel` must be "low", "medium", or "high" when provided.',
      };
    }
    thinkingLevel = normalized;
  }

  const stream = raw.stream === undefined ? false : raw.stream;
  if (typeof stream !== "boolean") {
    return { ok: false, error: "`stream` must be a boolean when provided." };
  }

  const firstTokenTimeoutMs =
    raw.firstTokenTimeoutMs === undefined
      ? DEFAULT_FIRST_TOKEN_TIMEOUT_MS
      : raw.firstTokenTimeoutMs;
  if (!isPositiveFiniteInt(firstTokenTimeoutMs) || firstTokenTimeoutMs > 600_000) {
    return {
      ok: false,
      error: "`firstTokenTimeoutMs` must be an integer between 1 and 600000.",
    };
  }

  const totalTimeoutMs =
    raw.totalTimeoutMs === undefined ? DEFAULT_TOTAL_TIMEOUT_MS : raw.totalTimeoutMs;
  if (!isPositiveFiniteInt(totalTimeoutMs) || totalTimeoutMs > 1_800_000) {
    return {
      ok: false,
      error: "`totalTimeoutMs` must be an integer between 1 and 1800000.",
    };
  }

  if (firstTokenTimeoutMs > totalTimeoutMs) {
    return {
      ok: false,
      error: "`firstTokenTimeoutMs` cannot exceed `totalTimeoutMs`.",
    };
  }

  const settleMs = raw.settleMs === undefined ? DEFAULT_SETTLE_MS : raw.settleMs;
  if (!isNonNegativeFiniteInt(settleMs) || settleMs > 30_000) {
    return {
      ok: false,
      error: "`settleMs` must be an integer between 0 and 30000.",
    };
  }

  const value: PromptRequest = {
    prompt: raw.prompt,
    mode: conversationId ? "reuse" : modeRaw,
    firstTokenTimeoutMs,
    totalTimeoutMs,
    settleMs,
  };
  if (conversationId !== undefined) {
    value.conversationId = conversationId;
  }
  if (model !== undefined) {
    value.model = model;
  }
  if (thinkingLevel !== undefined) {
    value.thinkingLevel = thinkingLevel;
  }
  if (stream) {
    value.stream = true;
  }

  return { ok: true, value };
}

export function isExtensionMessage(raw: unknown): raw is ExtensionToServerMessage {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return false;
  }

  switch (raw.type) {
    case "hello":
      return (
        typeof raw.protocolVersion === "number" &&
        typeof raw.token === "string" &&
        typeof raw.extensionVersion === "string"
      );
    case "ping":
      return typeof raw.ts === "number";
    case "prompt_chunk":
      return (
        typeof raw.requestId === "string" &&
        typeof raw.delta === "string" &&
        typeof raw.markdown === "string" &&
        typeof raw.text === "string"
      );
    case "prompt_result": {
      if (!isRecord(raw.payload)) {
        return false;
      }
      const p = raw.payload;
      return (
        typeof p.requestId === "string" &&
        typeof p.markdown === "string" &&
        typeof p.text === "string" &&
        Array.isArray(p.codeBlocks) &&
        (typeof p.conversationId === "string" || p.conversationId === null) &&
        isConversationMode(p.mode) &&
        isRecord(p.timing) &&
        (typeof p.timing.firstTokenMs === "number" || p.timing.firstTokenMs === null) &&
        typeof p.timing.generationMs === "number"
      );
    }
    case "prompt_error":
      return (
        typeof raw.requestId === "string" &&
        isRecord(raw.error) &&
        isBridgeErrorCode(raw.error.code) &&
        typeof raw.error.message === "string"
      );
    case "ui_check_result":
      return (
        typeof raw.requestId === "string" &&
        isRecord(raw.result) &&
        typeof raw.result.ok === "boolean" &&
        Array.isArray(raw.result.selectors) &&
        typeof raw.result.selectorsVersion === "string"
      );
    case "models_result":
      return (
        typeof raw.requestId === "string" &&
        isRecord(raw.result) &&
        (typeof raw.result.currentModel === "string" || raw.result.currentModel === null) &&
        Array.isArray(raw.result.models)
      );
    case "models_error":
      return (
        typeof raw.requestId === "string" &&
        isRecord(raw.error) &&
        isBridgeErrorCode(raw.error.code) &&
        typeof raw.error.message === "string"
      );
    default:
      return false;
  }
}

export function isServerMessage(raw: unknown): raw is ServerToExtensionMessage {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return false;
  }

  switch (raw.type) {
    case "hello_ack":
      return typeof raw.protocolVersion === "number" && typeof raw.serverTime === "string";
    case "pong":
      return typeof raw.ts === "number";
    case "run_prompt":
      return isRecord(raw.payload) && typeof raw.payload.requestId === "string";
    case "cancel_prompt":
      return typeof raw.requestId === "string" && typeof raw.reason === "string";
    case "check_ui":
      return typeof raw.requestId === "string";
    case "list_models":
      return typeof raw.requestId === "string";
    default:
      return false;
  }
}
