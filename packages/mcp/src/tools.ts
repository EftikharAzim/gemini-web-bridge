import fs from "node:fs";
import path from "node:path";
import {
  BridgeError,
  clearSessions,
  createClient,
  deleteSession,
  ensureServerRunning,
  extractCodeOutput,
  getSession,
  listSessions,
  normalizeThinkingLevel,
} from "@gemini-web-bridge/client";
import type { ConversationMode, PromptResult, ThinkingLevel } from "@gemini-web-bridge/client";
import { resolveServerUrl } from "@gemini-web-bridge/shared/node";
import type { McpToolCallResult, McpToolDefinition } from "./protocol.js";
import { isRecord } from "./protocol.js";

const DELTA_PROGRESS_THROTTLE_MS = 1_000;
const HEARTBEAT_PROGRESS_MS = 10_000;

export interface ToolExecutionContext {
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  url?: string;
  token?: string;
  autoStart: boolean;
  signal: AbortSignal;
  onProgress?: (progress: number, message: string) => void;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "gemini_prompt",
    description:
      "Send a prompt to the user's authenticated gemini.google.com Chrome session via the local bridge daemon. Defaults to a fresh chat unless `session` or `conversationId` is supplied. Returns structured JSON with markdown or extracted code, conversationId, model metadata, and timing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Prompt text to submit to Gemini.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional paths to local UTF-8 text/code files to attach as context (512 KB/file, 1.5 MB total). Restricted to GEMINI_BRIDGE_ALLOWED_ROOTS when set.",
        },
        session: {
          type: "string",
          description:
            "Optional named local session mapping a memorable name to a Gemini conversationId.",
        },
        conversationId: {
          type: "string",
          description: "Optional specific Gemini conversation ID to continue.",
        },
        newChat: {
          type: "boolean",
          description: "Set true to force starting a new chat even when `session` exists.",
        },
        model: {
          type: "string",
          description: "Optional Gemini model/mode name (call gemini_list_models to discover).",
        },
        thinkingLevel: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Optional thinking level when supported by the selected model.",
        },
        codeOnly: {
          type: "boolean",
          description: "Return only extracted fenced code block(s) instead of full Markdown.",
        },
        codeIndex: {
          type: "integer",
          minimum: 1,
          description: "1-based index of a specific fenced code block to extract (implies codeOnly).",
        },
        maxResponseChars: {
          type: "integer",
          minimum: 100,
          description: "Optional character cap to truncate long responses for context-window budgeting.",
        },
        firstTokenTimeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: 600000,
          description: "Optional timeout (ms) waiting for Gemini to start responding.",
        },
        totalTimeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: 1800000,
          description: "Optional total generation timeout (ms).",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "gemini_status",
    description:
      "Check whether the local bridge server and Chrome extension are connected, inspect queue state, and optionally run a Gemini UI selector/auth/challenge/rate-limit check.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        checkUi: {
          type: "boolean",
          description: "Run a DOM selector, auth, challenge, and rate-limit check in the Gemini tab.",
        },
        inspectMenu: {
          type: "boolean",
          description: "When checkUi is true, also open the model menu and save a diagnostic snapshot.",
        },
        autoStart: {
          type: "boolean",
          description:
            "Override whether to auto-start the local daemon if stopped (defaults to false for status-only checks, true when checkUi is requested).",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "gemini_list_models",
    description:
      "List the models and thinking levels currently visible in the user's gemini.google.com model switcher so callers never guess model names.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "gemini_sessions",
    description: "Manage named local Gemini conversation sessions (list, get, delete, clear).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "get", "delete", "clear"],
          description: "Session store operation to perform.",
        },
        name: {
          type: "string",
          description: "Session name (required for `get` and `delete`).",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

function jsonContent(payload: unknown, isError = false): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(err: unknown): McpToolCallResult {
  const bridgeErr =
    err instanceof BridgeError
      ? err
      : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
  return jsonContent({ error: bridgeErr.toJSON() }, true);
}

function getOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new BridgeError("INVALID_REQUEST", `Argument \`${key}\` must be a string.`);
  }
  return value;
}

function getOptionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new BridgeError("INVALID_REQUEST", `Argument \`${key}\` must be a boolean.`);
  }
  return value;
}

function getOptionalPositiveInt(
  args: Record<string, unknown>,
  key: string,
  min = 1,
  max?: number,
): number | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
    throw new BridgeError("INVALID_REQUEST", `Argument \`${key}\` must be an integer ${range}.`);
  }
  return value;
}

function getOptionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new BridgeError("INVALID_REQUEST", `Argument \`${key}\` must be an array of strings.`);
  }
  return value;
}

function parseAllowedRoots(env: NodeJS.ProcessEnv): string[] {
  const raw = env.GEMINI_BRIDGE_ALLOWED_ROOTS?.trim();
  if (!raw) {
    return [];
  }
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const resolved = path.resolve(entry);
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const normRoot = process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
  const rel = path.relative(normRoot, normTarget);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function validateAllowedFilePaths(filePaths: string[] | undefined, env: NodeJS.ProcessEnv): void {
  if (!filePaths || filePaths.length === 0) {
    return;
  }
  const allowedRoots = parseAllowedRoots(env);
  if (allowedRoots.length === 0) {
    return;
  }

  for (const filePath of filePaths) {
    const resolved = path.resolve(filePath);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // File may not exist yet; still validate the lexical resolved path against allowed roots.
    }
    const allowed = allowedRoots.some((root) => isPathInsideRoot(canonical, root));
    if (!allowed) {
      throw new BridgeError(
        "INVALID_REQUEST",
        `File path "${filePath}" is outside GEMINI_BRIDGE_ALLOWED_ROOTS.`,
      );
    }
  }
}

function formatTruncatedOutput(
  text: string,
  maxResponseChars: number | undefined,
): { value: string; truncated: boolean; originalLength?: number } {
  if (maxResponseChars === undefined || text.length <= maxResponseChars) {
    return { value: text, truncated: false };
  }
  return {
    value: `${text.slice(0, maxResponseChars)}\n\n[truncated ${text.length - maxResponseChars} chars]`,
    truncated: true,
    originalLength: text.length,
  };
}

function buildPromptResponse(
  result: PromptResult,
  options: { codeOnly: boolean; codeIndex?: number; maxResponseChars?: number },
): Record<string, unknown> {
  if (options.codeOnly || options.codeIndex !== undefined) {
    const rawCode = extractCodeOutput(result, options.codeIndex);
    const sized = formatTruncatedOutput(rawCode, options.maxResponseChars);
    return {
      code: sized.value,
      codeBlockCount: result.codeBlocks.length,
      conversationId: result.conversationId,
      mode: result.mode,
      model: result.model ?? null,
      thinkingLevel: result.thinkingLevel ?? null,
      timing: result.timing,
      ...(sized.truncated ? { truncated: true, originalLength: sized.originalLength } : {}),
    };
  }

  const sized = formatTruncatedOutput(result.markdown, options.maxResponseChars);
  const codeBlockChars = result.codeBlocks.reduce((sum, block) => sum + block.code.length, 0);
  const omitCodeBlocks =
    options.maxResponseChars !== undefined &&
    result.codeBlocks.length > 0 &&
    (sized.truncated || codeBlockChars > options.maxResponseChars);
  return {
    markdown: sized.value,
    ...(omitCodeBlocks
      ? { codeBlockCount: result.codeBlocks.length, codeBlocksOmitted: true }
      : { codeBlocks: result.codeBlocks }),
    conversationId: result.conversationId,
    mode: result.mode,
    model: result.model ?? null,
    thinkingLevel: result.thinkingLevel ?? null,
    timing: result.timing,
    ...(sized.truncated ? { truncated: true, originalLength: sized.originalLength } : {}),
  };
}

async function runGeminiPrompt(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<McpToolCallResult> {
  const prompt = getOptionalString(args, "prompt");
  if (!prompt || prompt.trim().length === 0) {
    throw new BridgeError("INVALID_REQUEST", "Argument `prompt` must be a non-empty string.");
  }

  const files = getOptionalStringArray(args, "files");
  validateAllowedFilePaths(files, ctx.env);

  const session = getOptionalString(args, "session");
  const conversationId = getOptionalString(args, "conversationId");
  const newChat = getOptionalBoolean(args, "newChat") ?? false;
  if (newChat && conversationId) {
    throw new BridgeError("INVALID_REQUEST", "Cannot combine `newChat: true` with `conversationId`.");
  }

  const model = getOptionalString(args, "model");
  const rawThinking = getOptionalString(args, "thinkingLevel");
  let thinkingLevel: ThinkingLevel | undefined;
  if (rawThinking !== undefined) {
    const normalized = normalizeThinkingLevel(rawThinking);
    if (!normalized) {
      throw new BridgeError(
        "INVALID_REQUEST",
        `Invalid thinkingLevel "${rawThinking}". Use "low", "medium", or "high".`,
      );
    }
    thinkingLevel = normalized;
  }

  const codeIndex = getOptionalPositiveInt(args, "codeIndex", 1);
  const codeOnly = (getOptionalBoolean(args, "codeOnly") ?? false) || codeIndex !== undefined;
  const maxResponseChars = getOptionalPositiveInt(args, "maxResponseChars", 100);
  const firstTokenTimeoutMs = getOptionalPositiveInt(args, "firstTokenTimeoutMs", 1, 600_000);
  const totalTimeoutMs = getOptionalPositiveInt(args, "totalTimeoutMs", 1, 1_800_000);

  const serverUrl = resolveServerUrl(ctx.url, ctx.env);
  if (ctx.autoStart) {
    await ensureServerRunning({
      url: serverUrl,
      token: ctx.token,
      homeDir: ctx.homeDir,
      autoStart: true,
    });
  }

  const client = createClient({
    url: serverUrl,
    token: ctx.token,
    homeDir: ctx.homeDir,
    env: ctx.env,
  });

  // Never send ambiguous bare "reuse" from MCP; default to stateless "new" unless a session or conversationId is given.
  const mode: ConversationMode | undefined = newChat
    ? "new"
    : conversationId
      ? "reuse"
      : session
        ? undefined
        : "new";

  let progressStep = 0;
  let lastDeltaEmitAt = 0;
  let currentPhase = "starting";
  const emitProgress = (message: string) => {
    if (!ctx.onProgress) {
      return;
    }
    progressStep += 1;
    ctx.onProgress(progressStep, message);
  };

  const heartbeatTimer = ctx.onProgress
    ? setInterval(() => {
        emitProgress(`Still ${currentPhase} in Gemini...`);
      }, HEARTBEAT_PROGRESS_MS)
    : null;
  heartbeatTimer?.unref?.();

  try {
    const gen = client.promptStream({
      prompt,
      files,
      mode,
      conversationId,
      session,
      model,
      thinkingLevel,
      firstTokenTimeoutMs,
      totalTimeoutMs,
      signal: ctx.signal,
    });

    let step = await gen.next();
    while (!step.done) {
      const event = step.value;
      if (event.type === "status") {
        currentPhase = event.phase;
        emitProgress(`Bridge phase: ${event.phase}`);
      } else if (event.type === "delta") {
        currentPhase = "streaming";
        const now = Date.now();
        if (now - lastDeltaEmitAt >= DELTA_PROGRESS_THROTTLE_MS) {
          lastDeltaEmitAt = now;
          emitProgress(`Streaming (${event.markdown.length} chars)`);
        }
      }
      step = await gen.next();
    }

    const result = step.value;
    const payload = buildPromptResponse(result, { codeOnly, codeIndex, maxResponseChars });
    return jsonContent(payload);
  } finally {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
    }
  }
}

async function runGeminiStatus(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<McpToolCallResult> {
  const checkUi = getOptionalBoolean(args, "checkUi") ?? false;
  const inspectMenu = getOptionalBoolean(args, "inspectMenu") ?? false;
  const autoStartOverride = getOptionalBoolean(args, "autoStart");
  const shouldStart = autoStartOverride ?? (checkUi ? ctx.autoStart : false);
  const serverUrl = resolveServerUrl(ctx.url, ctx.env);

  if (shouldStart) {
    await ensureServerRunning({
      url: serverUrl,
      token: ctx.token,
      homeDir: ctx.homeDir,
      autoStart: true,
    });
  }

  const client = createClient({
    url: serverUrl,
    token: ctx.token,
    homeDir: ctx.homeDir,
    env: ctx.env,
  });

  let status;
  try {
    status = await client.status(ctx.signal);
  } catch (err) {
    if (!shouldStart && err instanceof BridgeError && err.code === "EXTENSION_DISCONNECTED") {
      return jsonContent({
        serverOk: false,
        extensionConnected: false,
        url: serverUrl,
        error: err.message,
      });
    }
    throw err;
  }

  if (!checkUi) {
    return jsonContent({ status });
  }

  const uiCheck = await client.checkUi({ inspectMenu, signal: ctx.signal });
  return jsonContent({ status, uiCheck });
}

async function runGeminiListModels(ctx: ToolExecutionContext): Promise<McpToolCallResult> {
  const serverUrl = resolveServerUrl(ctx.url, ctx.env);
  if (ctx.autoStart) {
    await ensureServerRunning({
      url: serverUrl,
      token: ctx.token,
      homeDir: ctx.homeDir,
      autoStart: true,
    });
  }
  const client = createClient({
    url: serverUrl,
    token: ctx.token,
    homeDir: ctx.homeDir,
    env: ctx.env,
  });
  const models = await client.listModels(ctx.signal);
  return jsonContent(models);
}

function runGeminiSessions(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): McpToolCallResult {
  const action = getOptionalString(args, "action");
  const storeOpts = { homeDir: ctx.homeDir, env: ctx.env };

  switch (action) {
    case "list":
      return jsonContent({ sessions: listSessions(storeOpts) });
    case "get": {
      const name = getOptionalString(args, "name");
      if (!name) {
        throw new BridgeError("INVALID_REQUEST", "Argument `name` is required for action `get`.");
      }
      return jsonContent({ session: getSession(name, storeOpts) });
    }
    case "delete": {
      const name = getOptionalString(args, "name");
      if (!name) {
        throw new BridgeError(
          "INVALID_REQUEST",
          "Argument `name` is required for action `delete`.",
        );
      }
      return jsonContent({ name, deleted: deleteSession(name, storeOpts) });
    }
    case "clear":
      return jsonContent({ cleared: clearSessions(storeOpts) });
    default:
      throw new BridgeError(
        "INVALID_REQUEST",
        `Unknown action "${action ?? ""}". Use "list", "get", "delete", or "clear".`,
      );
  }
}

export async function callMcpTool(
  name: string,
  rawArgs: unknown,
  ctx: ToolExecutionContext,
): Promise<McpToolCallResult> {
  try {
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isRecord(args)) {
      throw new BridgeError("INVALID_REQUEST", "Tool arguments must be a JSON object.");
    }

    switch (name) {
      case "gemini_prompt":
        return await runGeminiPrompt(args, ctx);
      case "gemini_status":
        return await runGeminiStatus(args, ctx);
      case "gemini_list_models":
        return await runGeminiListModels(ctx);
      case "gemini_sessions":
        return runGeminiSessions(args, ctx);
      default:
        return jsonContent(
          {
            error: new BridgeError("INVALID_REQUEST", `Unknown tool "${name}".`).toJSON(),
          },
          true,
        );
    }
  } catch (err) {
    return errorResult(err);
  }
}
