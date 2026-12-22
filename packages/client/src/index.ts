export {
  BridgeError,
  ERROR_REQUIRES_HUMAN_ACTION,
  ERROR_RETRYABLE,
  THINKING_LEVELS,
  extractCodeOutput,
  formatBridgeError,
  formatPromptResult,
  isThinkingLevel,
  markdownToPlainText,
  normalizeThinkingLevel,
} from "@gemini-web-bridge/shared";
export type {
  BridgeErrorCode,
  BridgeStatus,
  CodeBlock,
  ConversationMode,
  ModelOption,
  ModelsResult,
  OutputFormat,
  PromptResult,
  PromptStreamEvent,
  PromptTiming,
  SerializedBridgeError,
  ThinkingLevel,
  ThinkingLevelOption,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
export {
  clearSessions,
  deleteSession,
  getSession,
  listSessions,
  upsertSession,
} from "@gemini-web-bridge/shared/node";
export type { SessionRecord } from "@gemini-web-bridge/shared/node";
export { createClient } from "./client.js";
export type { GeminiClientOptions, GeminiWebClient, PromptOptions } from "./client.js";
export {
  ensureServerRunning,
  isLoopbackUrl,
  removePidFile,
  startDaemon,
  stopDaemon,
} from "./daemon.js";
export type {
  EnsureServerOptions,
  StartDaemonOptions,
  StartDaemonResult,
  StopDaemonOptions,
} from "./daemon.js";
