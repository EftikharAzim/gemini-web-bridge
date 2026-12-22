import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  BridgeError,
  formatBridgeError,
  normalizeThinkingLevel,
} from "@gemini-web-bridge/client";
import type { GeminiWebClient, ThinkingLevel } from "@gemini-web-bridge/client";
import { getSession } from "@gemini-web-bridge/shared/node";
import { createStreamPrinter } from "./stream-printer.js";

export interface InteractiveChatOptions {
  client: GeminiWebClient;
  sessionName?: string;
  conversationId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  stream: boolean;
  firstTokenTimeoutMs?: number;
  totalTimeoutMs?: number;
  settleMs?: number;
}

const CHAT_HELP = `Chat commands:
  /help                  Show this help
  /new                   Start a new Gemini conversation
  /models                List available models and thinking levels
  /model [name]          Show or switch the active model
  /thinking [level]      Show or switch thinking level (low, medium, high, default)
  /file <path> [prompt]  Send a local UTF-8 file with optional instruction
  /save <path>           Save the last assistant reply (UTF-8)
  /session               Show current conversation ID, session name, model, and thinking level
  /exit, /quit           Exit chat`;

export async function runInteractiveChat(options: InteractiveChatOptions): Promise<number> {
  const { client } = options;
  let conversationId = options.conversationId;
  let model = options.model;
  let thinkingLevel = options.thinkingLevel;
  let lastMarkdown = "";
  let inFlightController: AbortController | null = null;
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (options.sessionName && !conversationId) {
    const existing = getSession(options.sessionName);
    if (existing) {
      conversationId = existing.conversationId;
      if (!model && existing.model) {
        model = existing.model;
      }
      if (!thinkingLevel && existing.thinkingLevel) {
        thinkingLevel = existing.thinkingLevel;
      }
    }
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: isInteractive ? process.stdout : undefined,
    terminal: isInteractive,
  });

  // Queue lines so buffered/piped multi-line input is never dropped during async turns
  // and close events cleanly resolve pending reads (avoiding unsettled top-level await).
  const lineQueue: string[] = [];
  let closed = false;
  let waiter: ((value: string | null) => void) | null = null;

  const onLine = (line: string) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else {
      lineQueue.push(line);
    }
  };

  const onClose = () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
  };

  const nextLine = (): Promise<string | null> => {
    if (lineQueue.length > 0) {
      return Promise.resolve(lineQueue.shift()!);
    }
    if (closed) {
      return Promise.resolve(null);
    }
    if (isInteractive) {
      process.stdout.write("you> ");
    }
    return new Promise<string | null>((resolve) => {
      waiter = resolve;
    });
  };

  const onSigint = () => {
    if (inFlightController) {
      inFlightController.abort();
      process.stderr.write("\n[cancelled]\n");
    } else {
      rl.close();
    }
  };

  rl.on("line", onLine);
  rl.on("close", onClose);
  rl.on("SIGINT", onSigint);

  if (isInteractive) {
    console.log("gemini-web interactive chat (type /help for commands, /exit to quit)");
    console.log(
      `session=${options.sessionName ?? "(unnamed)"} conversation=${conversationId ?? "(new)"} model=${model ?? "(default)"} thinking=${thinkingLevel ?? "(default)"} stream=${options.stream ? "on" : "off"}`,
    );
  }

  const sendTurn = async (promptText: string, files?: string[]): Promise<void> => {
    const controller = new AbortController();
    inFlightController = controller;
    try {
      const mode = conversationId ? "reuse" : "new";
      if (options.stream) {
        const printer = createStreamPrinter("markdown");
        const gen = client.promptStream({
          prompt: promptText,
          files,
          mode,
          conversationId,
          session: options.sessionName,
          model,
          thinkingLevel,
          firstTokenTimeoutMs: options.firstTokenTimeoutMs,
          totalTimeoutMs: options.totalTimeoutMs,
          settleMs: options.settleMs,
          signal: controller.signal,
        });

        let step = await gen.next();
        while (!step.done) {
          const event = step.value;
          if (event.type === "delta") {
            printer.onDelta(event.markdown);
          }
          step = await gen.next();
        }

        const result = step.value;
        printer.onFinal(result.markdown);
        lastMarkdown = result.markdown;
        conversationId = result.conversationId ?? conversationId;
        if (result.model) {
          model = result.model;
        }
      } else {
        const result = await client.prompt({
          prompt: promptText,
          files,
          mode,
          conversationId,
          session: options.sessionName,
          model,
          thinkingLevel,
          firstTokenTimeoutMs: options.firstTokenTimeoutMs,
          totalTimeoutMs: options.totalTimeoutMs,
          settleMs: options.settleMs,
          signal: controller.signal,
        });
        process.stdout.write(`${result.markdown}\n`);
        lastMarkdown = result.markdown;
        conversationId = result.conversationId ?? conversationId;
        if (result.model) {
          model = result.model;
        }
      }
    } catch (err) {
      const bridgeErr =
        err instanceof BridgeError
          ? err
          : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
      if (bridgeErr.code !== "GENERATION_ABORTED") {
        console.error(formatBridgeError(bridgeErr.toJSON(), "markdown"));
      }
    } finally {
      inFlightController = null;
    }
  };

  try {
    while (true) {
      const line = await nextLine();
      if (line === null) {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/help") {
        console.log(CHAT_HELP);
        continue;
      }
      if (trimmed === "/new") {
        conversationId = undefined;
        console.log("Started new conversation context.");
        continue;
      }
      if (trimmed === "/session") {
        console.log(
          `session=${options.sessionName ?? "(unnamed)"} conversation=${conversationId ?? "(new)"} model=${model ?? "(default)"} thinking=${thinkingLevel ?? "(default)"}`,
        );
        continue;
      }
      if (trimmed === "/models") {
        try {
          const models = await client.listModels();
          for (const item of models.models) {
            const mark = item.selected ? "*" : " ";
            const suffix = item.disabled ? " (disabled)" : "";
            console.log(` ${mark} ${item.name}${suffix}${item.description ? ` - ${item.description}` : ""}`);
          }
          if (models.thinkingLevels && models.thinkingLevels.length > 0) {
            console.log(`Thinking levels (current: ${models.currentThinkingLevel ?? "unknown"}):`);
            for (const item of models.thinkingLevels) {
              const mark = item.selected ? "*" : " ";
              const suffix = item.disabled ? " (disabled)" : "";
              console.log(` ${mark} ${item.level}${suffix}`);
            }
          }
        } catch (err) {
          const bridgeErr =
            err instanceof BridgeError
              ? err
              : new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
          console.error(formatBridgeError(bridgeErr.toJSON(), "markdown"));
        }
        continue;
      }
      if (trimmed === "/thinking" || trimmed.startsWith("/thinking ")) {
        const next = trimmed.slice("/thinking".length).trim();
        if (!next) {
          console.log(`Current thinking level override: ${thinkingLevel ?? "(default)"}`);
        } else if (next.toLowerCase() === "default" || next.toLowerCase() === "none") {
          thinkingLevel = undefined;
          console.log("Thinking level override cleared.");
        } else {
          const normalized = normalizeThinkingLevel(next);
          if (!normalized) {
            console.error('Invalid thinking level. Use "low", "medium", "high", or "default".');
          } else {
            thinkingLevel = normalized;
            console.log(`Thinking level set to "${thinkingLevel}" (applied on next prompt).`);
          }
        }
        continue;
      }
      if (trimmed === "/model" || trimmed.startsWith("/model ")) {
        const next = trimmed.slice("/model".length).trim();
        if (!next) {
          console.log(`Current model override: ${model ?? "(default)"}`);
        } else {
          model = next;
          console.log(`Model set to "${model}" (applied on next prompt).`);
        }
        continue;
      }
      if (trimmed === "/save" || trimmed.startsWith("/save ")) {
        const rawTarget = trimmed.slice("/save".length).trim();
        const targetPath = rawTarget.replace(/^(["'])(.*)\1$/, "$2").trim();
        if (!targetPath) {
          console.error("Usage: /save <path>");
          continue;
        }
        if (!lastMarkdown) {
          console.error("No assistant reply yet to save.");
          continue;
        }
        try {
          const resolved = path.resolve(targetPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, `${lastMarkdown}\n`, "utf8");
          console.log(`Saved last reply to ${resolved}`);
        } catch (err) {
          console.error(`Could not save reply: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (trimmed === "/file" || trimmed.startsWith("/file ")) {
        const rest = trimmed.slice("/file".length).trim();
        const match = rest.match(/^("([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*))?$/);
        const filePath = match?.[2] ?? match?.[3] ?? match?.[4];
        const instruction = match?.[5]?.trim() || "Please review this file.";
        if (!filePath) {
          console.error("Usage: /file <path> [prompt]");
          continue;
        }
        await sendTurn(instruction, [filePath]);
        continue;
      }

      await sendTurn(line);
    }
  } finally {
    rl.off("line", onLine);
    rl.off("close", onClose);
    rl.off("SIGINT", onSigint);
    rl.close();
  }

  return 0;
}
