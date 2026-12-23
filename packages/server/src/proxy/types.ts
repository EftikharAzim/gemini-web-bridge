import type {
  ConversationMode,
  ExtensionPromptResultPayload,
  ModelsResult,
  ThinkingLevel,
} from "@gemini-web-bridge/shared";

export interface CanonicalTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type CanonicalToolChoice =
  | "none"
  | "auto"
  | "required"
  | { type: "tool"; name: string };

export interface CanonicalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface CanonicalToolResult {
  toolCallId: string;
  name?: string;
  content: string;
  isError?: boolean;
}

export interface CanonicalMessage {
  role: "user" | "assistant" | "tool";
  text?: string;
  toolCalls?: CanonicalToolCall[];
  toolResults?: CanonicalToolResult[];
}

export interface CanonicalRequest {
  requestedModel: string;
  system?: string;
  messages: CanonicalMessage[];
  tools: CanonicalTool[];
  toolChoice: CanonicalToolChoice;
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  stream: boolean;
}

export interface CanonicalTurnResult {
  text: string;
  toolCalls: CanonicalToolCall[];
  stopReason: "stop" | "tool_calls";
  model: string;
  conversationId: string | null;
  inputTokens: number;
  outputTokens: number;
}

export interface BridgeTurnChunk {
  delta: string;
  markdown: string;
  text: string;
}

export interface BridgeTurnArgs {
  prompt: string;
  mode: ConversationMode;
  conversationId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  stream?: boolean;
  signal?: AbortSignal;
  onChunk?: (chunk: BridgeTurnChunk) => void;
}

export type BridgeTurnRunner = (args: BridgeTurnArgs) => Promise<ExtensionPromptResultPayload>;

export interface ProxyDependencies {
  runTurn: BridgeTurnRunner;
  listModels: (signal?: AbortSignal) => Promise<ModelsResult>;
  isExtensionConnected?: () => boolean;
  env: NodeJS.ProcessEnv;
  defaultModel?: string;
  keepaliveMs: number;
  maxPromptChars: number;
  threadCache: ThreadCacheLike;
}

export interface ThreadCacheEntry {
  conversationId: string;
  turnCount: number;
}

export interface ThreadCacheLike {
  lookup(hash: string): ThreadCacheEntry | null;
  store(hash: string, conversationId: string, turnCount: number): void;
  invalidate(hash: string): void;
  invalidateConversation?(conversationId: string): void;
}

export interface ProxyRequestMeta {
  mode?: ConversationMode;
  cache?: "hit" | "miss";
  model?: string;
  thinkingLevel?: ThinkingLevel;
  promptChars?: number;
  stream?: boolean;
  toolCalls?: number;
  errorCode?: string;
}
