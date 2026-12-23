import crypto from "node:crypto";
import { BridgeError, normalizeThinkingLevel } from "@gemini-web-bridge/shared";
import type { ConversationMode, ThinkingLevel } from "@gemini-web-bridge/shared";
import type {
  BridgeTurnRunner,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalTool,
  CanonicalToolCall,
  CanonicalToolChoice,
  CanonicalTurnResult,
  ThreadCacheEntry,
  ThreadCacheLike,
} from "./types.js";

const DEFAULT_MAX_PROMPT_CHARS = 200_000;
const DEFAULT_TOOL_CATALOG_MAX_CHARS = 24_000;
const DEFAULT_CACHE_MAX_ENTRIES = 32;
const DEFAULT_CACHE_TTL_MS = 30 * 60_000;

const TOOL_CALL_OPEN = "<gwb_tool_call>";
const TOOL_CALL_CLOSE = "</gwb_tool_call>";
const TOOL_RESULT_BLOCK_RE = /<gwb_tool_result\b[^>]*>[\s\S]*?<\/gwb_tool_result>/g;

// Match trailing delimiters left open in partial DOM snapshots while streaming plain text.
const UNSTABLE_TRAILING_MD_CLOSERS = /(?:\n`{3,}|\n~{3,}|\n\$\$|[`*~_$]+)$/;

const FOREIGN_MODEL_PATTERN =
  /^(?:claude|gpt|o1|o3|o4|codex|chatgpt|text-davinci|anthropic|openai)(?:$|[-_./:])|^(?:default|gemini-web)$/i;
const FAST_FOREIGN_MODEL_PATTERN = /(?:^|[-_./:])(?:haiku|mini|nano)(?:$|[-_./:])/i;

export interface ResolvedModelSpec {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  modelKey: string;
}

export function mapEffortToThinkingLevel(raw: unknown): ThinkingLevel | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "low") {
    return "low";
  }
  if (normalized === "medium") {
    return "medium";
  }
  if (normalized === "high" || normalized === "xhigh" || normalized === "max") {
    return "high";
  }
  return undefined;
}

function splitModelAndThinking(raw: string): { base: string; suffixThinking?: ThinkingLevel } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.*?)[:/](low|medium|high)$/i);
  if (match && match[1] && match[2]) {
    const level = normalizeThinkingLevel(match[2]);
    if (level) {
      return { base: match[1].trim(), suffixThinking: level };
    }
  }
  return { base: trimmed };
}

export function resolveGeminiModelSpec(
  requestedModel: string | undefined,
  explicitThinking: ThinkingLevel | undefined,
  env: NodeJS.ProcessEnv = process.env,
  defaultModelOverride?: string,
): ResolvedModelSpec {
  const rawModel = requestedModel?.trim() || "";
  const { base, suffixThinking } = splitModelAndThinking(rawModel);
  let thinkingLevel = explicitThinking ?? suffixThinking;
  let model: string | undefined;

  if (!base || FOREIGN_MODEL_PATTERN.test(base)) {
    const envDefault = (defaultModelOverride ?? env.GEMINI_BRIDGE_PROXY_DEFAULT_MODEL)?.trim();
    if (envDefault) {
      const parsedDefault = splitModelAndThinking(envDefault);
      if (parsedDefault.base) {
        model = parsedDefault.base;
      }
      if (!thinkingLevel && parsedDefault.suffixThinking) {
        thinkingLevel = parsedDefault.suffixThinking;
      }
    } else if (base && FAST_FOREIGN_MODEL_PATTERN.test(base)) {
      model = "Auto";
    }
    // Otherwise leave `model` undefined so the proxy uses whatever Gemini model is already active.
  } else {
    model = base;
  }

  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    modelKey: `${model ?? "(active)"}:${thinkingLevel ?? "(default)"}`,
  };
}

export function estimateTokens(text: string): number {
  if (!text) {
    return 1;
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateRequestTokens(req: Pick<CanonicalRequest, "system" | "messages" | "tools">): number {
  let chars = (req.system ?? "").length;
  if (req.tools.length > 0) {
    chars += JSON.stringify(req.tools).length;
  }
  for (const msg of req.messages) {
    chars += (msg.text ?? "").length;
    if (msg.toolCalls) {
      chars += JSON.stringify(msg.toolCalls).length;
    }
    if (msg.toolResults) {
      for (const tr of msg.toolResults) {
        chars += tr.content.length + (tr.name?.length ?? 0) + tr.toolCallId.length;
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`);
  }
  return `{${pairs.join(",")}}`;
}

function normalizeMessagesForHash(messages: CanonicalMessage[]): unknown[] {
  return messages.map((msg) => ({
    role: msg.role,
    text: msg.text ?? "",
    toolCalls: (msg.toolCalls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: tc.arguments,
    })),
    toolResults: (msg.toolResults ?? []).map((tr) => ({
      toolCallId: tr.toolCallId,
      name: tr.name ?? "",
      content: tr.content,
      isError: Boolean(tr.isError),
    })),
  }));
}

export function computePrefixHash(
  modelKey: string,
  system: string | undefined,
  tools: CanonicalTool[],
  messagesSlice: CanonicalMessage[],
): string {
  const payload = stableStringify({
    modelKey,
    system: system ?? "",
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: pruneSchema(t.parameters),
    })),
    messages: normalizeMessagesForHash(messagesSlice),
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

interface StoredCacheEntry extends ThreadCacheEntry {
  updatedAt: number;
}

export class ThreadCache implements ThreadCacheLike {
  private readonly entries = new Map<string, StoredCacheEntry>();
  private readonly hashByConversation = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  invalidate(hash: string): void {
    const existing = this.entries.get(hash);
    if (!existing) {
      return;
    }
    this.entries.delete(hash);
    if (this.hashByConversation.get(existing.conversationId) === hash) {
      this.hashByConversation.delete(existing.conversationId);
    }
  }

  invalidateConversation(conversationId: string): void {
    const prevHash = this.hashByConversation.get(conversationId);
    if (prevHash !== undefined) {
      this.entries.delete(prevHash);
      this.hashByConversation.delete(conversationId);
    }
  }

  lookup(hash: string): ThreadCacheEntry | null {
    const entry = this.entries.get(hash);
    if (!entry) {
      return null;
    }
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.invalidate(hash);
      return null;
    }
    // Refresh LRU order.
    this.entries.delete(hash);
    entry.updatedAt = Date.now();
    this.entries.set(hash, entry);
    return { conversationId: entry.conversationId, turnCount: entry.turnCount };
  }

  store(hash: string, conversationId: string, turnCount: number): void {
    if (!conversationId) {
      return;
    }
    this.invalidateConversation(conversationId);
    this.invalidate(hash);
    this.entries.set(hash, { conversationId, turnCount, updatedAt: Date.now() });
    this.hashByConversation.set(conversationId, hash);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.invalidate(oldestKey);
    }
  }
}

function pruneSchemaMap(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = prunePropertySchema(v);
  }
  return out;
}

function prunePropertySchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (src.type !== undefined) {
    out.type = src.type;
  }
  if ("const" in src && src.const !== undefined) {
    out.const = src.const;
  }
  if (typeof src.$ref === "string") {
    out.$ref = src.$ref;
  }
  if (typeof src.description === "string" && src.description.trim().length > 0) {
    out.description = src.description.trim();
  }
  if (Array.isArray(src.enum)) {
    out.enum = src.enum;
  }
  if (src.items && typeof src.items === "object") {
    out.items = prunePropertySchema(src.items);
  }
  if (src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)) {
    out.properties = pruneSchemaMap(src.properties);
  }
  if (Array.isArray(src.required)) {
    out.required = src.required.filter((item) => typeof item === "string");
  }
  if (typeof src.additionalProperties === "boolean") {
    out.additionalProperties = src.additionalProperties;
  } else if (
    src.additionalProperties &&
    typeof src.additionalProperties === "object" &&
    !Array.isArray(src.additionalProperties)
  ) {
    out.additionalProperties = prunePropertySchema(src.additionalProperties);
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(src[combinator])) {
      out[combinator] = src[combinator].map((branch) => prunePropertySchema(branch));
    }
  }
  for (const defsKey of ["$defs", "definitions"] as const) {
    if (src[defsKey] && typeof src[defsKey] === "object" && !Array.isArray(src[defsKey])) {
      out[defsKey] = pruneSchemaMap(src[defsKey]);
    }
  }
  return out;
}

export function pruneSchema(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const pruned = prunePropertySchema(raw);
  if (pruned.type === undefined) {
    pruned.type = "object";
  }
  return pruned;
}

function truncateDescription(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (maxLen <= 0 || collapsed.length === 0) {
    return "";
  }
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function capSchemaDescriptions(
  schema: Record<string, unknown>,
  maxLen: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  if (typeof out.description === "string") {
    const capped = truncateDescription(out.description, maxLen);
    if (capped) {
      out.description = capped;
    } else {
      delete out.description;
    }
  }
  const mapEntries = (obj: unknown): Record<string, unknown> => {
    const result: Record<string, unknown> = {};
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return result;
    }
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      result[key] =
        value && typeof value === "object" && !Array.isArray(value)
          ? capSchemaDescriptions(value as Record<string, unknown>, maxLen)
          : value;
    }
    return result;
  };
  if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    out.properties = mapEntries(out.properties);
  }
  if (out.items && typeof out.items === "object" && !Array.isArray(out.items)) {
    out.items = capSchemaDescriptions(out.items as Record<string, unknown>, maxLen);
  }
  if (
    out.additionalProperties &&
    typeof out.additionalProperties === "object" &&
    !Array.isArray(out.additionalProperties)
  ) {
    out.additionalProperties = capSchemaDescriptions(
      out.additionalProperties as Record<string, unknown>,
      maxLen,
    );
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(out[combinator])) {
      out[combinator] = out[combinator].map((branch) =>
        branch && typeof branch === "object" && !Array.isArray(branch)
          ? capSchemaDescriptions(branch as Record<string, unknown>, maxLen)
          : branch,
      );
    }
  }
  for (const defsKey of ["$defs", "definitions"] as const) {
    if (out[defsKey] && typeof out[defsKey] === "object" && !Array.isArray(out[defsKey])) {
      out[defsKey] = mapEntries(out[defsKey]);
    }
  }
  return out;
}

export function serializeToolCatalog(
  tools: CanonicalTool[],
  maxChars = DEFAULT_TOOL_CATALOG_MAX_CHARS,
): string {
  const baseCatalog = tools.map((tool) => {
    const description = tool.description.replace(/\s+/g, " ").trim();
    return {
      name: tool.name,
      ...(description ? { description } : {}),
      parameters: pruneSchema(tool.parameters),
    };
  });

  let serialized = JSON.stringify(baseCatalog);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  for (const cap of [320, 160, 80, 0]) {
    const capped = baseCatalog.map((entry) => {
      const description = truncateDescription(entry.description ?? "", cap);
      return {
        name: entry.name,
        ...(description ? { description } : {}),
        parameters: capSchemaDescriptions(entry.parameters, cap),
      };
    });
    serialized = JSON.stringify(capped);
    if (serialized.length <= maxChars) {
      return serialized;
    }
  }

  return serialized;
}

function buildToolPreamble(tools: CanonicalTool[], toolChoice: CanonicalToolChoice): string {
  if (tools.length === 0 || toolChoice === "none") {
    return "";
  }

  const choiceRule =
    toolChoice === "required"
      ? "You MUST emit at least one <gwb_tool_call> in this response."
      : typeof toolChoice === "object" && toolChoice.type === "tool"
        ? `You MUST call the tool "${toolChoice.name}" using <gwb_tool_call> in this response.`
        : "Only emit <gwb_tool_call> blocks when calling a tool is necessary; otherwise reply normally.";

  return [
    "## Tool Calling Protocol",
    "You have access to the following tools (JSON Schema parameters):",
    serializeToolCatalog(tools),
    "",
    "Rules:",
    `1. To invoke a tool, emit one block per call using EXACTLY this format (strict JSON inside the tags):`,
    `${TOOL_CALL_OPEN}`,
    `{"name": "tool_name", "arguments": {"arg": "value"}}`,
    `${TOOL_CALL_CLOSE}`,
    "2. Never wrap <gwb_tool_call> blocks inside Markdown code fences (no ``` backticks).",
    "3. You may emit multiple <gwb_tool_call> blocks in one response to run multiple tools.",
    "4. Stop immediately after the last </gwb_tool_call>. NEVER fabricate tool results or <gwb_tool_result> tags.",
    `5. ${choiceRule}`,
  ].join("\n");
}

function buildToolReminder(toolChoice: CanonicalToolChoice): string {
  if (toolChoice === "required") {
    return "Reminder: Emit at least one valid <gwb_tool_call>{\"name\":\"...\",\"arguments\":{...}}</gwb_tool_call> block (no code fences), and stop after the closing tag.";
  }
  if (typeof toolChoice === "object" && toolChoice.type === "tool") {
    return `Reminder: Call "${toolChoice.name}" using <gwb_tool_call>{"name":"${toolChoice.name}","arguments":{...}}</gwb_tool_call> (no code fences), and stop after the closing tag.`;
  }
  return 'Reminder: If invoking a tool, emit raw <gwb_tool_call>{"name":"...","arguments":{...}}</gwb_tool_call> blocks (no code fences) and stop immediately after.';
}

function serializeMessage(msg: CanonicalMessage, toolResultMaxLen?: number): string {
  const parts: string[] = [];

  if (msg.role === "assistant") {
    if (msg.text && msg.text.trim().length > 0) {
      parts.push(`<gwb_assistant>\n${msg.text.trim()}\n</gwb_assistant>`);
    }
    for (const tc of msg.toolCalls ?? []) {
      parts.push(
        `${TOOL_CALL_OPEN}\n${JSON.stringify({ name: tc.name, arguments: tc.arguments })}\n${TOOL_CALL_CLOSE}`,
      );
    }
    return parts.join("\n");
  }

  if (msg.text && msg.text.trim().length > 0) {
    parts.push(`<gwb_user>\n${msg.text.trim()}\n</gwb_user>`);
  }

  for (const tr of msg.toolResults ?? []) {
    let content = tr.content;
    if (toolResultMaxLen !== undefined && content.length > toolResultMaxLen) {
      content = `${content.slice(0, toolResultMaxLen)}\n[truncated ${content.length - toolResultMaxLen} chars]`;
    }
    const status = tr.isError ? "error" : "ok";
    const nameAttr = tr.name ? ` name="${tr.name}"` : "";
    parts.push(`<gwb_tool_result id="${tr.toolCallId}"${nameAttr} status="${status}">\n${content}\n</gwb_tool_result>`);
  }

  return parts.join("\n");
}

export interface RenderedTurnPrompt {
  prompt: string;
  mode: ConversationMode;
  conversationId?: string;
  matchedPrefixHash?: string;
  previousTurnCount: number;
}

export function renderPromptForTurn(
  req: CanonicalRequest,
  modelKey: string,
  threadCache: ThreadCacheLike,
  maxPromptChars = DEFAULT_MAX_PROMPT_CHARS,
): RenderedTurnPrompt {
  const effectiveTools = req.toolChoice === "none" ? [] : req.tools;
  const toolsActive = effectiveTools.length > 0;

  let lastAsstIdx = -1;
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    if (req.messages[i]?.role === "assistant") {
      lastAsstIdx = i;
      break;
    }
  }

  if (lastAsstIdx >= 0 && lastAsstIdx < req.messages.length - 1) {
    const prefixHash = computePrefixHash(
      modelKey,
      req.system,
      effectiveTools,
      req.messages.slice(0, lastAsstIdx + 1),
    );
    const cached = threadCache.lookup(prefixHash);
    if (cached) {
      const deltaSections = req.messages
        .slice(lastAsstIdx + 1)
        .map((msg) => serializeMessage(msg))
        .filter((s) => s.length > 0);
      if (toolsActive && (cached.turnCount % 4 === 0 || req.toolChoice !== "auto")) {
        deltaSections.push(buildToolReminder(req.toolChoice));
      }
      const deltaPrompt = deltaSections.join("\n\n").trim();
      if (deltaPrompt.length > 0 && deltaPrompt.length <= maxPromptChars) {
        return {
          prompt: deltaPrompt,
          mode: "reuse",
          conversationId: cached.conversationId,
          matchedPrefixHash: prefixHash,
          previousTurnCount: cached.turnCount,
        };
      }
    }
  }

  const headerParts: string[] = [];
  if (req.system && req.system.trim().length > 0) {
    headerParts.push(`## System Instructions\n${req.system.trim()}`);
  }
  const toolPreamble = buildToolPreamble(req.tools, req.toolChoice);
  if (toolPreamble) {
    headerParts.push(toolPreamble);
  }

  const assemble = (resultLimitForOlder?: number): string => {
    const msgParts: string[] = [];
    for (let i = 0; i < req.messages.length; i += 1) {
      const isOlder = i < req.messages.length - 2;
      const serialized = serializeMessage(
        req.messages[i]!,
        isOlder ? resultLimitForOlder : undefined,
      );
      if (serialized) {
        msgParts.push(serialized);
      }
    }
    const sections = [...headerParts];
    if (msgParts.length > 0) {
      if (headerParts.length > 0) {
        sections.push("## Conversation\n" + msgParts.join("\n\n"));
      } else if (req.messages.length === 1 && req.messages[0]?.role === "user" && !req.messages[0].toolResults?.length) {
        // Send clean single-turn user prompts without wrapper tags when no system/tools preamble is needed.
        sections.push((req.messages[0].text ?? "").trim());
      } else {
        sections.push(msgParts.join("\n\n"));
      }
    }
    if (toolsActive) {
      sections.push("Respond now following the Tool Calling Protocol above.");
    }
    return sections.join("\n\n").trim();
  };

  let prompt = assemble();
  if (prompt.length > maxPromptChars) {
    for (const cap of [2_000, 500, 120]) {
      prompt = assemble(cap);
      if (prompt.length <= maxPromptChars) {
        break;
      }
    }
  }

  if (prompt.length === 0) {
    throw new BridgeError(
      "INVALID_REQUEST",
      "Rendered prompt is empty (no supported text or tool content found).",
    );
  }

  if (prompt.length > maxPromptChars) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Rendered prompt (${prompt.length} chars) exceeds proxy maximum (${maxPromptChars} chars).`,
    );
  }

  return {
    prompt,
    mode: "new",
    previousTurnCount: 0,
  };
}

interface ScannedToolCallBlock {
  openStart: number;
  end: number;
  jsonText: string;
  unclosed?: boolean;
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function scanBalancedJsonEnd(text: string, start: number): number | null {
  let i = skipWhitespace(text, start);
  if (i >= text.length || text[i] !== "{") {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return null;
}

function matchFenceOpen(text: string, lineStart: number): { fenceChar: string; fenceLen: number; bodyStart: number } | null {
  let i = lineStart;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    i += 1;
  }
  const ch = text[i];
  if (ch !== "`" && ch !== "~") {
    return null;
  }
  let len = 0;
  while (i + len < text.length && text[i + len] === ch) {
    len += 1;
  }
  if (len < 3) {
    return null;
  }
  const nl = text.indexOf("\n", i + len);
  if (nl === -1) {
    return { fenceChar: ch, fenceLen: len, bodyStart: text.length };
  }
  return { fenceChar: ch, fenceLen: len, bodyStart: nl + 1 };
}

function advancePastFenceClose(text: string, bodyStart: number, fenceChar: string, fenceLen: number): number {
  let pos = bodyStart;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    let i = pos;
    while (i < lineEnd && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
    let count = 0;
    while (i + count < lineEnd && text[i + count] === fenceChar) {
      count += 1;
    }
    if (count >= fenceLen) {
      let rest = i + count;
      while (rest < lineEnd && (text[rest] === " " || text[rest] === "\t")) {
        rest += 1;
      }
      if (rest === lineEnd) {
        return nl === -1 ? text.length : nl + 1;
      }
    }
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }
  return text.length;
}

// Single-pass forward scanner so backticks inside tool-call JSON arguments never swallow
// sibling tool calls and literal `</gwb_tool_call>` inside a JSON string never truncates the block.
function scanToolCallBlocks(rawMarkdown: string): ScannedToolCallBlock[] {
  const blocks: ScannedToolCallBlock[] = [];
  let pos = 0;

  while (pos < rawMarkdown.length) {
    if (pos === 0 || rawMarkdown[pos - 1] === "\n") {
      const fence = matchFenceOpen(rawMarkdown, pos);
      if (fence) {
        pos = advancePastFenceClose(rawMarkdown, fence.bodyStart, fence.fenceChar, fence.fenceLen);
        continue;
      }
    }

    if (rawMarkdown[pos] === "`") {
      let tickLen = 0;
      while (pos + tickLen < rawMarkdown.length && rawMarkdown[pos + tickLen] === "`") {
        tickLen += 1;
      }
      const lineEnd = rawMarkdown.indexOf("\n", pos + tickLen);
      const searchLimit = lineEnd === -1 ? rawMarkdown.length : lineEnd;
      let cursor = pos + tickLen;
      let closedAt = -1;
      while (cursor < searchLimit) {
        if (rawMarkdown[cursor] !== "`") {
          cursor += 1;
          continue;
        }
        let runLen = 0;
        while (cursor + runLen < searchLimit && rawMarkdown[cursor + runLen] === "`") {
          runLen += 1;
        }
        if (runLen === tickLen) {
          closedAt = cursor + runLen;
          break;
        }
        cursor += runLen;
      }
      pos = closedAt !== -1 ? closedAt : pos + tickLen;
      continue;
    }

    if (rawMarkdown.startsWith(TOOL_CALL_OPEN, pos)) {
      const openStart = pos;
      const contentStart = pos + TOOL_CALL_OPEN.length;
      const jsonEnd = scanBalancedJsonEnd(rawMarkdown, contentStart);
      if (jsonEnd !== null) {
        const afterWs = skipWhitespace(rawMarkdown, jsonEnd);
        if (rawMarkdown.startsWith(TOOL_CALL_CLOSE, afterWs)) {
          const end = afterWs + TOOL_CALL_CLOSE.length;
          blocks.push({
            openStart,
            end,
            jsonText: rawMarkdown.slice(contentStart, jsonEnd).trim(),
          });
          pos = end;
          continue;
        }
      }

      const closeIdx = rawMarkdown.indexOf(TOOL_CALL_CLOSE, contentStart);
      const nextOpenIdx = rawMarkdown.indexOf(TOOL_CALL_OPEN, contentStart);
      if (closeIdx === -1 || (nextOpenIdx !== -1 && nextOpenIdx < closeIdx)) {
        blocks.push({ openStart, end: contentStart, jsonText: "", unclosed: true });
        pos = contentStart;
        continue;
      }

      const end = closeIdx + TOOL_CALL_CLOSE.length;
      blocks.push({
        openStart,
        end,
        jsonText: rawMarkdown.slice(contentStart, closeIdx).trim(),
      });
      pos = end;
      continue;
    }

    pos += 1;
  }

  return blocks;
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function validateToolArguments(
  tool: CanonicalTool,
  args: Record<string, unknown>,
): string[] {
  const errors: string[] = [];
  const params = tool.parameters ?? {};
  const required = Array.isArray(params.required)
    ? params.required.filter((k): k is string => typeof k === "string")
    : [];

  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      errors.push(`Tool "${tool.name}" missing required argument "${key}".`);
    }
  }

  const properties =
    params.properties && typeof params.properties === "object" && !Array.isArray(params.properties)
      ? (params.properties as Record<string, unknown>)
      : {};

  for (const [key, value] of Object.entries(args)) {
    const propSchema = properties[key];
    if (!propSchema || typeof propSchema !== "object" || Array.isArray(propSchema)) {
      continue;
    }
    const typeSpec = (propSchema as Record<string, unknown>).type;
    if (typeof typeSpec === "string") {
      if (!matchesJsonType(value, typeSpec)) {
        errors.push(`Tool "${tool.name}" argument "${key}" must be of type "${typeSpec}".`);
      }
    } else if (Array.isArray(typeSpec)) {
      const allowed = typeSpec.filter((t): t is string => typeof t === "string");
      if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(value, t))) {
        errors.push(
          `Tool "${tool.name}" argument "${key}" must be one of types: ${allowed.join(", ")}.`,
        );
      }
    }
  }

  return errors;
}

function parseJsonWithTrailingCommaCleanup(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const cleaned = raw.replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(cleaned);
  }
}

export interface ParsedToolCallResponse {
  prose: string;
  toolCalls: CanonicalToolCall[];
  errors: string[];
  attemptedToolCall: boolean;
}

export function parseToolCallResponse(
  rawMarkdown: string,
  tools: CanonicalTool[],
  toolChoice: CanonicalToolChoice,
): ParsedToolCallResponse {
  if (tools.length === 0 || toolChoice === "none") {
    return { prose: rawMarkdown.trim(), toolCalls: [], errors: [], attemptedToolCall: false };
  }

  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const toolCalls: CanonicalToolCall[] = [];
  const errors: string[] = [];
  const blocks = scanToolCallBlocks(rawMarkdown);
  const firstTagStart = blocks.length > 0 ? blocks[0]!.openStart : null;

  for (const block of blocks) {
    if (block.unclosed) {
      errors.push("Unclosed <gwb_tool_call> tag (missing </gwb_tool_call>).");
      continue;
    }

    const inner = block.jsonText;
    let parsed: unknown;
    try {
      parsed = parseJsonWithTrailingCommaCleanup(inner);
    } catch (err) {
      errors.push(
        `Invalid JSON inside <gwb_tool_call>: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push("<gwb_tool_call> payload must be a JSON object with `name` and `arguments`.");
      continue;
    }

    const obj = parsed as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name) {
      errors.push('<gwb_tool_call> missing string field "name".');
      continue;
    }

    const tool = toolMap.get(name);
    if (!tool) {
      errors.push(`Unknown tool "${name}". Available tools: ${tools.map((t) => t.name).join(", ")}.`);
      continue;
    }

    if (typeof toolChoice === "object" && toolChoice.type === "tool" && name !== toolChoice.name) {
      errors.push(`Expected tool "${toolChoice.name}", got "${name}".`);
      continue;
    }

    let args: Record<string, unknown>;
    if (obj.arguments === undefined) {
      args = {};
    } else if (
      obj.arguments &&
      typeof obj.arguments === "object" &&
      !Array.isArray(obj.arguments)
    ) {
      args = obj.arguments as Record<string, unknown>;
    } else {
      errors.push(`Tool "${name}" field "arguments" must be a JSON object.`);
      continue;
    }

    const argErrors = validateToolArguments(tool, args);
    if (argErrors.length > 0) {
      errors.push(...argErrors);
      continue;
    }

    toolCalls.push({
      id: `call_${crypto.randomBytes(6).toString("hex")}`,
      name,
      arguments: args,
    });
  }

  const rawProse = firstTagStart !== null ? rawMarkdown.slice(0, firstTagStart) : rawMarkdown;
  const prose = rawProse.replace(TOOL_RESULT_BLOCK_RE, "").trim();

  if (toolCalls.length === 0 && errors.length === 0) {
    if (toolChoice === "required") {
      errors.push("Tool call required, but no <gwb_tool_call> block was emitted.");
    } else if (typeof toolChoice === "object" && toolChoice.type === "tool") {
      errors.push(`Tool "${toolChoice.name}" must be called via <gwb_tool_call>.`);
    }
  }

  return {
    prose,
    toolCalls,
    errors,
    attemptedToolCall: firstTagStart !== null,
  };
}

function buildRepairPrompt(
  errors: string[],
  invalidDraft: string,
  tools: CanonicalTool[],
  toolChoice: CanonicalToolChoice,
  reuseSameThread: boolean,
  recentContext = "",
): string {
  const lines = [
    "Your previous tool-call output failed validation:",
    ...errors.map((e) => `- ${e}`),
    "",
  ];
  if (!reuseSameThread) {
    if (recentContext) {
      lines.push("Original request context:", recentContext, "");
    }
    lines.push("Invalid previous output:", invalidDraft.slice(0, 4_000), "");
    lines.push(buildToolPreamble(tools, toolChoice), "");
  }
  lines.push(
    "Reply again with ONLY valid <gwb_tool_call>{\"name\":\"...\",\"arguments\":{...}}</gwb_tool_call> block(s) (no code fences, no fabricated tool results).",
  );
  return lines.join("\n");
}

function longestCommonPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

export interface PreparedCanonicalTurn {
  modelSpec: ResolvedModelSpec;
  toolsActive: boolean;
  rendered: RenderedTurnPrompt;
}

export function prepareCanonicalTurn(
  req: CanonicalRequest,
  options: {
    env: NodeJS.ProcessEnv;
    defaultModel?: string;
    maxPromptChars?: number;
    threadCache: ThreadCacheLike;
  },
): PreparedCanonicalTurn {
  const modelSpec = resolveGeminiModelSpec(
    req.requestedModel,
    req.thinkingLevel,
    options.env,
    options.defaultModel,
  );
  const toolsActive = req.tools.length > 0 && req.toolChoice !== "none";
  const rendered = renderPromptForTurn(
    req,
    modelSpec.modelKey,
    options.threadCache,
    options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
  );
  return { modelSpec, toolsActive, rendered };
}

export async function executeCanonicalTurn(
  req: CanonicalRequest,
  runner: BridgeTurnRunner,
  options: {
    env: NodeJS.ProcessEnv;
    defaultModel?: string;
    maxPromptChars?: number;
    threadCache: ThreadCacheLike;
    prepared?: PreparedCanonicalTurn;
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
  },
): Promise<CanonicalTurnResult> {
  const prepared =
    options.prepared ??
    prepareCanonicalTurn(req, {
      env: options.env,
      defaultModel: options.defaultModel,
      maxPromptChars: options.maxPromptChars,
      threadCache: options.threadCache,
    });
  const { modelSpec, toolsActive, rendered } = prepared;
  const effectiveTools = req.toolChoice === "none" ? [] : req.tools;

  // Consume the cached prefix before dispatching so retries or forks after an in-flight
  // mutation/failure never append onto an already-advanced Gemini web conversation.
  if (rendered.mode === "reuse") {
    if (rendered.conversationId) {
      options.threadCache.invalidateConversation?.(rendered.conversationId);
    }
    if (rendered.matchedPrefixHash) {
      options.threadCache.invalidate(rendered.matchedPrefixHash);
    }
  }

  // Stream live prose only when tools are disabled so malformed tool tags are never leaked over SSE.
  let emittedText = "";
  const streamPlainText = !toolsActive && req.stream && options.onTextDelta !== undefined;
  const emitStableText = (snapshot: string, isFinal: boolean) => {
    if (!options.onTextDelta) {
      return;
    }
    const target = isFinal ? snapshot : snapshot.replace(UNSTABLE_TRAILING_MD_CLOSERS, "");
    if (!target) {
      return;
    }
    if (target.startsWith(emittedText)) {
      const tail = target.slice(emittedText.length);
      if (tail) {
        emittedText = target;
        options.onTextDelta(tail);
      }
      return;
    }
    if (isFinal) {
      const lcp = longestCommonPrefix(emittedText, target);
      const tail = target.slice(lcp);
      if (tail) {
        emittedText = target;
        options.onTextDelta(tail);
      }
    }
  };

  let extResult = await runner({
    prompt: rendered.prompt,
    mode: rendered.mode,
    ...(rendered.conversationId ? { conversationId: rendered.conversationId } : {}),
    ...(modelSpec.model ? { model: modelSpec.model } : {}),
    ...(modelSpec.thinkingLevel ? { thinkingLevel: modelSpec.thinkingLevel } : {}),
    stream: streamPlainText,
    signal: options.signal,
    onChunk: streamPlainText ? (chunk) => emitStableText(chunk.markdown, false) : undefined,
  });

  const inputTokens = estimateRequestTokens(req);
  let parsed = parseToolCallResponse(extResult.markdown, req.tools, req.toolChoice);

  // At most one automatic repair turn when tool-call syntax/schema validation fails.
  if (toolsActive && parsed.errors.length > 0) {
    const reuseSameThread = Boolean(extResult.conversationId);
    const recentContext = reuseSameThread
      ? ""
      : req.messages
          .slice(-4)
          .map((m) => serializeMessage(m, 1_000))
          .filter(Boolean)
          .join("\n\n")
          .slice(0, 6_000);
    const repairPrompt = buildRepairPrompt(
      parsed.errors,
      extResult.markdown,
      req.tools,
      req.toolChoice,
      reuseSameThread,
      recentContext,
    );
    extResult = await runner({
      prompt: repairPrompt,
      mode: reuseSameThread ? "reuse" : "new",
      ...(reuseSameThread && extResult.conversationId
        ? { conversationId: extResult.conversationId }
        : {}),
      ...(modelSpec.model ? { model: modelSpec.model } : {}),
      ...(modelSpec.thinkingLevel ? { thinkingLevel: modelSpec.thinkingLevel } : {}),
      stream: false,
      signal: options.signal,
    });
    parsed = parseToolCallResponse(extResult.markdown, req.tools, req.toolChoice);
    if (parsed.errors.length > 0) {
      throw new BridgeError(
        "INTERNAL_ERROR",
        `Gemini returned an invalid tool call after repair retry: ${parsed.errors.join("; ")}`,
        {
          retryable: false,
          details: { validationErrors: parsed.errors },
        },
      );
    }
  }

  if (streamPlainText) {
    emitStableText(parsed.prose, true);
  }

  const stopReason: "stop" | "tool_calls" = parsed.toolCalls.length > 0 ? "tool_calls" : "stop";
  const outputText =
    parsed.prose +
    (parsed.toolCalls.length > 0 ? JSON.stringify(parsed.toolCalls) : "");
  const outputTokens = estimateTokens(outputText);

  if (extResult.conversationId) {
    const assistantMsg: CanonicalMessage = {
      role: "assistant",
      ...(parsed.prose ? { text: parsed.prose } : {}),
      ...(parsed.toolCalls.length > 0 ? { toolCalls: parsed.toolCalls } : {}),
    };
    const nextHash = computePrefixHash(modelSpec.modelKey, req.system, effectiveTools, [
      ...req.messages,
      assistantMsg,
    ]);
    options.threadCache.store(nextHash, extResult.conversationId, rendered.previousTurnCount + 1);
  }

  return {
    text: parsed.prose,
    toolCalls: parsed.toolCalls,
    stopReason,
    model: extResult.model ?? modelSpec.model ?? req.requestedModel ?? "gemini-web",
    conversationId: extResult.conversationId,
    inputTokens,
    outputTokens,
  };
}
