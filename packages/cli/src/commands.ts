import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  BridgeError,
  createClient,
  ensureServerRunning,
  extractCodeOutput,
  formatBridgeError,
  formatPromptResult,
  normalizeThinkingLevel,
  removePidFile,
  startDaemon,
  stopDaemon,
} from "@gemini-web-bridge/client";
import type {
  BridgeStatus,
  ModelsResult,
  OutputFormat,
  PromptResult,
  ThinkingLevel,
  UiCheckResult,
} from "@gemini-web-bridge/client";
import {
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_SETTLE_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_WS_PATH,
  isOutputFormat,
} from "@gemini-web-bridge/shared";
import {
  clearSessions,
  composePromptWithContext,
  deleteSession,
  formatHostForUrl,
  listSessions,
  readFileAttachment,
  readOrCreateToken,
  readToken,
  resolvePidPath,
  resolveServerUrl,
} from "@gemini-web-bridge/shared/node";
import { createBridgeServer } from "@gemini-web-bridge/server";
import { runInteractiveChat } from "./chat.js";
import { createStreamPrinter } from "./stream-printer.js";

export const HELP_TEXT = `gemini-web - Execute prompts through your authenticated gemini.google.com Chrome session

Usage:
  gemini-web [options] <prompt>
  git diff | gemini-web [options] "Review this diff"
  gemini-web - [options]
  gemini-web chat [-s <name>] [-c <id>] [-m <model>] [-t <level>] [--no-stream]
  gemini-web models [--format json] [--url <url>] [--token <token>]
  gemini-web sessions [list | rm <name> | clear] [--format json]
  gemini-web serve [--daemon | -d] [--port <port>] [--host 127.0.0.1]
  gemini-web stop [--url <url>] [--token <token>]
  gemini-web status [--format json] [--url <url>] [--token <token>]
  gemini-web doctor [--menu] [--format json] [--url <url>] [--token <token>]
  gemini-web token

Prompt Options:
  --new-chat                    Start a new chat (default)
  -r, --reuse-chat              Reuse the current managed Gemini chat
  -c, --conversation <id>       Continue a specific Gemini conversation ID (implies --reuse-chat)
  -s, --session <name>          Use a named local session (maps name <-> conversationId)
  -m, --model <name>            Select Gemini model/mode before sending (see \`gemini-web models\`)
  -t, --thinking <level>        Thinking level: low, medium, or high
  --stream                      Stream output to stdout as Gemini generates
  --code                        Output only extracted fenced code block(s)
  --code-index <n>              1-based code block index (implies --code)
  -o, --output <file>           Write final output directly as UTF-8 to <file>
  -F, --file <path>             Attach a UTF-8 text/code file as context (repeatable)
  -f, --format <fmt>            Output format: markdown (default), text, json
  --no-stdin                    Ignore piped stdin
  --no-auto-start               Do not auto-start the local bridge daemon
  --first-token-timeout <ms>    First-token timeout (default: ${DEFAULT_FIRST_TOKEN_TIMEOUT_MS})
  --timeout <ms>                Total generation timeout (default: ${DEFAULT_TOTAL_TIMEOUT_MS})
  --settle <ms>                 Settle debounce after completion signal (default: ${DEFAULT_SETTLE_MS})
  --url <url>                   Bridge server URL (default: http://${DEFAULT_HOST}:${DEFAULT_PORT})
  --token <token>               Bridge bearer token (overrides GEMINI_BRIDGE_TOKEN and token file)
  --show-meta                   Print conversationId, model, and timing metadata to stderr
  -h, --help                    Show this help message
`;

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0 || String(value) !== raw.trim()) {
    throw new BridgeError("INVALID_REQUEST", `${name} must be a positive integer (got "${raw}").`);
  }
  return value;
}

function parseNonNegativeInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || String(value) !== raw.trim()) {
    throw new BridgeError("INVALID_REQUEST", `${name} must be a non-negative integer (got "${raw}").`);
  }
  return value;
}

function shouldAutoStart(noAutoStartFlag: boolean | undefined): boolean {
  if (noAutoStartFlag) {
    return false;
  }
  const envVal = process.env.GEMINI_BRIDGE_AUTO_START?.trim().toLowerCase();
  return envVal !== "0" && envVal !== "false" && envVal !== "no";
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function writeUtf8File(filePath: string, content: string): string {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const text = content.endsWith("\n") ? content : `${content}\n`;
  fs.writeFileSync(resolved, text, "utf8");
  return resolved;
}

function printStatus(status: BridgeStatus, format: OutputFormat): void {
  if (format === "json") {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(`Server: OK (protocol v${status.protocolVersion})`);
  console.log(
    `Extension: ${status.extensionConnected ? `Connected (v${status.extensionVersion ?? "?"})` : "Disconnected"}`,
  );
  console.log(`Last heartbeat: ${status.lastHeartbeatAt ?? "never"}`);
  console.log(`Queue length: ${status.queueLength}`);
  console.log(`Active request: ${status.activeRequestId ?? "none"}`);
  console.log(`Uptime: ${Math.round(status.uptimeMs / 1000)}s`);
}

function printDoctor(result: UiCheckResult, format: OutputFormat): void {
  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`UI Check: ${result.ok ? "OK" : "FAIL"}`);
  console.log(`Selectors version: ${result.selectorsVersion}`);
  console.log(`URL: ${result.url ?? "n/a"}`);
  console.log(`Conversation ID: ${result.conversationId ?? "none"}`);
  console.log(`Auth required: ${result.authRequired ? "YES (sign in manually in Chrome)" : "no"}`);
  console.log(`Challenge required: ${result.challengeRequired ? "YES (complete manually in Chrome)" : "no"}`);
  console.log(`Rate limited: ${result.rateLimited ?? "no"}`);
  if (result.error) {
    console.log(`Error: ${result.error}`);
  }
  if (result.diagnosticPath) {
    console.log(`Diagnostic: ${result.diagnosticPath}`);
  }
  if (result.selectors.length > 0) {
    console.log("");
    console.log("Selectors:");
    for (const item of result.selectors) {
      const status = item.matched ? "OK  " : "MISS";
      console.log(`  [${status}] ${item.key.padEnd(26)} count=${item.count} ${item.matchedSelector ?? ""}`);
    }
  }
}

function parseThinkingFlag(raw: string | undefined): ThinkingLevel | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = normalizeThinkingLevel(raw);
  if (!normalized) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Invalid --thinking level "${raw}". Use low, medium, or high.`,
    );
  }
  return normalized;
}

function printModels(result: ModelsResult, format: OutputFormat): void {
  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Current model: ${result.currentModel ?? "unknown"}`);
  console.log("");
  for (const model of result.models) {
    const marker = model.selected ? "*" : " ";
    const status = model.disabled ? " [disabled]" : "";
    const desc = model.description ? `  - ${model.description}` : "";
    console.log(`  ${marker} ${model.name}${status}${desc}`);
  }
  if (result.thinkingLevels && result.thinkingLevels.length > 0) {
    console.log("");
    console.log(`Current thinking level: ${result.currentThinkingLevel ?? "unknown"}`);
    for (const item of result.thinkingLevels) {
      const marker = item.selected ? "*" : " ";
      const status = item.disabled ? " [disabled]" : "";
      console.log(`  ${marker} ${item.level}${status}`);
    }
  }
}

export async function runCli(argv: string[]): Promise<number> {
  const firstArg = argv[0];

  if (firstArg === "help") {
    console.log(HELP_TEXT);
    return 0;
  }

  let outputFormat: OutputFormat = "markdown";

  try {
    if (firstArg === "token") {
      const { token } = readOrCreateToken();
      console.log(token);
      return 0;
    }

    if (firstArg === "stop") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          url: { type: "string" },
          token: { type: "string" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      const res = await stopDaemon({
        url: parsed.values.url ? resolveServerUrl(parsed.values.url) : undefined,
        token: parsed.values.token,
      });
      if (res.stopped) {
        console.log(`Stopped bridge server at ${res.url} (via ${res.method}).`);
        return 0;
      }
      console.log(`No running bridge server found at ${res.url}.`);
      return 0;
    }

    if (firstArg === "serve") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          host: { type: "string" },
          port: { type: "string" },
          daemon: { type: "boolean", short: "d" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      const host = parsed.values.host?.trim() || process.env.GEMINI_BRIDGE_HOST?.trim() || DEFAULT_HOST;
      const port =
        parsed.values.port !== undefined
          ? parseNonNegativeInt(parsed.values.port, "--port")!
          : DEFAULT_PORT;

      if (parsed.values.daemon) {
        const waitExtRaw = process.env.GEMINI_BRIDGE_WAIT_EXT_MS?.trim();
        const waitForExtensionMs = waitExtRaw !== undefined ? Number.parseInt(waitExtRaw, 10) : 2_500;
        const res = await startDaemon({
          host,
          port,
          waitForExtensionMs: Number.isFinite(waitForExtensionMs) && waitForExtensionMs >= 0 ? waitForExtensionMs : 2_500,
        });
        if (res.alreadyRunning) {
          console.log(`Bridge server is already running at ${res.url}${res.pid ? ` (pid ${res.pid})` : ""}.`);
        } else {
          console.log(`Started bridge daemon at ${res.url}${res.pid ? ` (pid ${res.pid})` : ""}.`);
          console.log(`Log file: ${res.logPath}`);
        }
        console.log(
          `Extension: ${res.extensionConnected ? "connected" : "waiting for Chrome to connect"}`,
        );
        return 0;
      }

      const pidPath = resolvePidPath();
      let shuttingDown = false;
      const logReqEnv = process.env.GEMINI_BRIDGE_LOG_REQUESTS?.trim().toLowerCase();
      const logRequests = logReqEnv !== "0" && logReqEnv !== "false" && logReqEnv !== "no";
      const bridge = createBridgeServer({
        host,
        port,
        logRequests,
        onShutdownRequested: () => {
          void stop();
        },
      });
      const addr = await bridge.start();
      fs.mkdirSync(path.dirname(pidPath), { recursive: true });
      fs.writeFileSync(
        pidPath,
        `${JSON.stringify({ pid: process.pid, host: addr.host, port: addr.port, url: addr.url, startedAt: new Date().toISOString() }, null, 2)}\n`,
        "utf8",
      );

      console.log(`gemini-web-bridge listening on ${addr.url}`);
      console.log(`WebSocket endpoint: ws://${formatHostForUrl(addr.host)}:${addr.port}${DEFAULT_WS_PATH}`);
      console.log(`Token file: ${bridge.tokenPath}`);
      console.log(`PID file: ${pidPath}`);
      console.log(`Diagnostics dir: ${bridge.diagnosticsDir}`);
      console.log("");
      console.log("First-time Chrome setup:");
      console.log("  1. Open chrome://extensions and enable Developer mode.");
      console.log("  2. Click 'Load unpacked' and select packages/extension/dist.");
      console.log("  3. Run `gemini-web token` and paste the token into the extension popup.");
      console.log("  4. Open https://gemini.google.com in Chrome and sign in manually once.");

      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const stop = async () => {
        if (shuttingDown) {
          return;
        }
        shuttingDown = true;
        try {
          await bridge.stop();
        } finally {
          removePidFile();
          resolveDone();
        }
      };
      process.once("SIGINT", () => void stop());
      process.once("SIGTERM", () => void stop());
      await done;
      return 0;
    }

    if (firstArg === "sessions") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          format: { type: "string", short: "f" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (parsed.values.format !== undefined) {
        if (!isOutputFormat(parsed.values.format)) {
          throw new BridgeError("INVALID_REQUEST", "--format must be markdown, text, or json.");
        }
        outputFormat = parsed.values.format;
      }

      const sub = parsed.positionals[0] ?? "list";
      if (sub === "list") {
        const items = listSessions();
        if (outputFormat === "json") {
          console.log(JSON.stringify(items, null, 2));
          return 0;
        }
        if (items.length === 0) {
          console.log("No saved sessions.");
          return 0;
        }
        for (const item of items) {
          console.log(
            `${item.name.padEnd(20)} ${item.conversationId.padEnd(20)} turns=${String(item.turns).padEnd(4)} model=${item.model ?? "-"} updated=${item.updatedAt}`,
          );
        }
        return 0;
      }

      if (sub === "rm" || sub === "delete") {
        const target = parsed.positionals[1];
        if (!target) {
          throw new BridgeError("INVALID_REQUEST", "Usage: gemini-web sessions rm <name>");
        }
        const removed = deleteSession(target);
        if (!removed) {
          console.error(`Session "${target}" not found.`);
          return 2;
        }
        console.log(`Removed session "${target}".`);
        return 0;
      }

      if (sub === "clear") {
        const count = clearSessions();
        console.log(`Cleared ${count} session${count === 1 ? "" : "s"}.`);
        return 0;
      }

      throw new BridgeError("INVALID_REQUEST", `Unknown sessions subcommand "${sub}". Use list, rm, or clear.`);
    }

    if (firstArg === "status") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          format: { type: "string", short: "f" },
          url: { type: "string" },
          token: { type: "string" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (parsed.values.format !== undefined) {
        if (!isOutputFormat(parsed.values.format)) {
          throw new BridgeError("INVALID_REQUEST", "--format must be markdown, text, or json.");
        }
        outputFormat = parsed.values.format;
      }
      const serverUrl = resolveServerUrl(parsed.values.url);
      const client = createClient({ url: serverUrl, token: parsed.values.token });
      const status = await client.status();
      printStatus(status, outputFormat);
      return status.extensionConnected ? 0 : 10;
    }

    if (firstArg === "doctor") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          format: { type: "string", short: "f" },
          menu: { type: "boolean" },
          url: { type: "string" },
          token: { type: "string" },
          "no-auto-start": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (parsed.values.format !== undefined) {
        if (!isOutputFormat(parsed.values.format)) {
          throw new BridgeError("INVALID_REQUEST", "--format must be markdown, text, or json.");
        }
        outputFormat = parsed.values.format;
      }
      const serverUrl = resolveServerUrl(parsed.values.url);
      await ensureServerRunning({
        url: serverUrl,
        token: parsed.values.token,
        autoStart: shouldAutoStart(parsed.values["no-auto-start"]),
      });
      const client = createClient({ url: serverUrl, token: parsed.values.token });
      const result = await client.checkUi({ inspectMenu: Boolean(parsed.values.menu) });
      printDoctor(result, outputFormat);
      if (result.ok) {
        return 0;
      }
      if (result.challengeRequired) {
        return 5;
      }
      if (result.authRequired) {
        return 4;
      }
      if (result.rateLimited) {
        return 6;
      }
      return 9;
    }

    if (firstArg === "models") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          format: { type: "string", short: "f" },
          url: { type: "string" },
          token: { type: "string" },
          "no-auto-start": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (parsed.values.format !== undefined) {
        if (!isOutputFormat(parsed.values.format)) {
          throw new BridgeError("INVALID_REQUEST", "--format must be markdown, text, or json.");
        }
        outputFormat = parsed.values.format;
      }
      const serverUrl = resolveServerUrl(parsed.values.url);
      await ensureServerRunning({
        url: serverUrl,
        token: parsed.values.token,
        autoStart: shouldAutoStart(parsed.values["no-auto-start"]),
      });
      const client = createClient({ url: serverUrl, token: parsed.values.token });
      const result = await client.listModels();
      printModels(result, outputFormat);
      return 0;
    }

    if (firstArg === "chat") {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          session: { type: "string", short: "s" },
          conversation: { type: "string", short: "c" },
          model: { type: "string", short: "m" },
          thinking: { type: "string", short: "t" },
          stream: { type: "boolean" },
          "no-stream": { type: "boolean" },
          "first-token-timeout": { type: "string" },
          timeout: { type: "string" },
          settle: { type: "string" },
          url: { type: "string" },
          token: { type: "string" },
          "no-auto-start": { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
      });
      if (parsed.values.help) {
        console.log(HELP_TEXT);
        return 0;
      }
      const serverUrl = resolveServerUrl(parsed.values.url);
      await ensureServerRunning({
        url: serverUrl,
        token: parsed.values.token,
        autoStart: shouldAutoStart(parsed.values["no-auto-start"]),
      });
      // Ensure token exists (if server was already running and user relies on token file).
      if (!parsed.values.token && !readToken()) {
        throw new BridgeError(
          "UNAUTHORIZED",
          "No bridge token found. Run `gemini-web serve` or `gemini-web token` first.",
        );
      }
      const client = createClient({ url: serverUrl, token: parsed.values.token });
      return runInteractiveChat({
        client,
        sessionName: parsed.values.session,
        conversationId: parsed.values.conversation,
        model: parsed.values.model,
        thinkingLevel: parseThinkingFlag(parsed.values.thinking),
        stream: parsed.values["no-stream"] ? false : true,
        firstTokenTimeoutMs: parsePositiveInt(
          parsed.values["first-token-timeout"],
          "--first-token-timeout",
        ),
        totalTimeoutMs: parsePositiveInt(parsed.values.timeout, "--timeout"),
        settleMs: parseNonNegativeInt(parsed.values.settle, "--settle"),
      });
    }

    // Default command: execute a prompt.
    const parsed = parseArgs({
      args: argv,
      options: {
        "new-chat": { type: "boolean" },
        "reuse-chat": { type: "boolean", short: "r" },
        conversation: { type: "string", short: "c" },
        session: { type: "string", short: "s" },
        model: { type: "string", short: "m" },
        thinking: { type: "string", short: "t" },
        stream: { type: "boolean" },
        code: { type: "boolean" },
        "code-index": { type: "string" },
        output: { type: "string", short: "o" },
        file: { type: "string", short: "F", multiple: true },
        format: { type: "string", short: "f" },
        "no-stdin": { type: "boolean" },
        "no-auto-start": { type: "boolean" },
        "first-token-timeout": { type: "string" },
        timeout: { type: "string" },
        settle: { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        "show-meta": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });

    if (parsed.values.help) {
      console.log(HELP_TEXT);
      return 0;
    }

    if (parsed.values.format !== undefined) {
      if (!isOutputFormat(parsed.values.format)) {
        throw new BridgeError("INVALID_REQUEST", "--format must be markdown, text, or json.");
      }
      outputFormat = parsed.values.format;
    }

    if (parsed.values["new-chat"] && parsed.values["reuse-chat"]) {
      throw new BridgeError("INVALID_REQUEST", "Cannot combine --new-chat and --reuse-chat.");
    }
    if (parsed.values["new-chat"] && parsed.values.conversation) {
      throw new BridgeError("INVALID_REQUEST", "Cannot combine --new-chat and --conversation.");
    }

    const codeIndex = parsePositiveInt(parsed.values["code-index"], "--code-index");
    const wantCode = Boolean(parsed.values.code) || codeIndex !== undefined;

    const nonDashPositionals = parsed.positionals.filter((p) => p !== "-");
    const hasDash = parsed.positionals.includes("-");
    const instruction = nonDashPositionals.join(" ").trim();

    const nonInteractiveEnv = process.env.GEMINI_BRIDGE_NON_INTERACTIVE?.trim().toLowerCase();
    const isNonInteractive =
      nonInteractiveEnv === "1" || nonInteractiveEnv === "true" || nonInteractiveEnv === "yes";

    let stdinText: string | undefined;
    if (hasDash || (!process.stdin.isTTY && !parsed.values["no-stdin"] && !isNonInteractive)) {
      const rawStdin = await readStdin();
      if (rawStdin.trim().length > 0) {
        stdinText = rawStdin;
      }
    }

    const filePaths = parsed.values.file ?? [];
    const attachments = filePaths.map((fp) => readFileAttachment(fp));

    if (!instruction && !stdinText && attachments.length === 0) {
      if (process.stdin.isTTY) {
        console.log(HELP_TEXT);
        return 2;
      }
      throw new BridgeError("INVALID_REQUEST", "Prompt cannot be empty.");
    }

    // Validate combined prompt eagerly before touching the network/daemon.
    const composedPrompt = composePromptWithContext({
      instruction: instruction || undefined,
      stdin: stdinText,
      files: attachments,
    });

    const thinkingLevel = parseThinkingFlag(parsed.values.thinking);
    const firstTokenTimeoutMs = parsePositiveInt(
      parsed.values["first-token-timeout"],
      "--first-token-timeout",
    );
    const totalTimeoutMs = parsePositiveInt(parsed.values.timeout, "--timeout");
    const settleMs = parseNonNegativeInt(parsed.values.settle, "--settle");

    const serverUrl = resolveServerUrl(parsed.values.url);
    await ensureServerRunning({
      url: serverUrl,
      token: parsed.values.token,
      autoStart: shouldAutoStart(parsed.values["no-auto-start"]),
    });

    const client = createClient({ url: serverUrl, token: parsed.values.token });

    const explicitMode = parsed.values["new-chat"]
      ? "new"
      : parsed.values.conversation || parsed.values["reuse-chat"]
        ? "reuse"
        : undefined;
    const mode = explicitMode ?? (parsed.values.session ? undefined : "new");

    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.once("SIGINT", onSigint);

    const outputPath = parsed.values.output;
    let result: PromptResult;

    try {
      if (parsed.values.stream) {
        const gen = client.promptStream({
          prompt: composedPrompt,
          mode,
          conversationId: parsed.values.conversation,
          session: parsed.values.session,
          model: parsed.values.model,
          thinkingLevel,
          firstTokenTimeoutMs,
          totalTimeoutMs,
          settleMs,
          signal: controller.signal,
        });

        const streamToStdout = outputFormat !== "json" && !wantCode && !outputPath;
        const printer = streamToStdout
          ? createStreamPrinter(outputFormat === "text" ? "text" : "markdown")
          : null;

        let step = await gen.next();
        while (!step.done) {
          const event = step.value;
          if (outputFormat === "json" && !wantCode && !outputPath) {
            process.stdout.write(`${JSON.stringify(event)}\n`);
          } else if (printer && event.type === "delta") {
            printer.onDelta(outputFormat === "text" ? event.text : event.markdown);
          }
          step = await gen.next();
        }
        result = step.value;

        if (printer) {
          printer.onFinal(outputFormat === "text" ? result.text : result.markdown);
        }

        if (wantCode || outputPath) {
          const rendered = wantCode
            ? extractCodeOutput(result, codeIndex)
            : formatPromptResult(result, outputFormat);
          if (outputPath) {
            const savedTo = writeUtf8File(outputPath, rendered);
            console.error(`Wrote UTF-8 output to ${savedTo}`);
          } else {
            process.stdout.write(`${rendered}\n`);
          }
        }
      } else {
        result = await client.prompt({
          prompt: composedPrompt,
          mode,
          conversationId: parsed.values.conversation,
          session: parsed.values.session,
          model: parsed.values.model,
          thinkingLevel,
          firstTokenTimeoutMs,
          totalTimeoutMs,
          settleMs,
          signal: controller.signal,
        });

        const rendered = wantCode
          ? extractCodeOutput(result, codeIndex)
          : formatPromptResult(result, outputFormat);

        if (outputPath) {
          const savedTo = writeUtf8File(outputPath, rendered);
          console.error(`Wrote UTF-8 output to ${savedTo}`);
        } else {
          process.stdout.write(`${rendered}\n`);
        }
      }
    } finally {
      process.off("SIGINT", onSigint);
    }

    if (parsed.values["show-meta"]) {
      console.error(
        `[meta] conversationId=${result.conversationId ?? "null"} mode=${result.mode} model=${result.model ?? "default"} thinking=${result.thinkingLevel ?? "default"} queueWaitMs=${result.timing.queueWaitMs} firstTokenMs=${result.timing.firstTokenMs ?? "null"} totalMs=${result.timing.totalMs}`,
      );
    }

    return 0;
  } catch (err) {
    const bridgeErr =
      err instanceof BridgeError
        ? err
        : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    console.error(formatBridgeError(bridgeErr.toJSON(), outputFormat));
    return bridgeErr.exitCode;
  }
}
