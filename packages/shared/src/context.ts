import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "./errors.js";
import { chooseCodeFence, inferCodeLanguage } from "./formatters.js";

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_PROMPT_BYTES = 1_500 * 1024;

export interface FileAttachmentInput {
  path: string;
  content: string;
  language: string;
}

export interface ComposePromptOptions {
  instruction?: string;
  stdin?: string;
  files?: FileAttachmentInput[];
  maxTotalBytes?: number;
}

export function readFileAttachment(
  filePath: string,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
): FileAttachmentInput {
  const resolved = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      throw new BridgeError("INVALID_REQUEST", `Attached file not found: ${filePath}`);
    }
    throw new BridgeError("INVALID_REQUEST", `Could not access file "${filePath}": ${nodeErr.message}`);
  }

  if (!stat.isFile()) {
    throw new BridgeError("INVALID_REQUEST", `Attached path is not a regular file: ${filePath}`);
  }

  if (stat.size > maxFileBytes) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Attached file "${filePath}" is ${stat.size} bytes (max ${maxFileBytes} bytes).`,
    );
  }

  const buffer = fs.readFileSync(resolved);
  if (buffer.includes(0)) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Attached file "${filePath}" appears to be binary (contains NUL bytes). Only UTF-8 text files are supported.`,
    );
  }

  return {
    path: filePath,
    content: buffer.toString("utf8").replace(/\r\n/g, "\n"),
    language: inferCodeLanguage(filePath),
  };
}

export function composePromptWithContext(options: ComposePromptOptions): string {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_PROMPT_BYTES;
  const sections: string[] = [];

  const instruction = options.instruction?.trim() ?? "";
  if (instruction.length > 0) {
    sections.push(instruction);
  }

  const stdin = options.stdin?.replace(/\r\n/g, "\n") ?? "";
  if (stdin.trim().length > 0) {
    const trimmedStdin = stdin.replace(/\n+$/, "");
    if (sections.length === 0) {
      sections.push(trimmedStdin);
    } else {
      const fence = chooseCodeFence(trimmedStdin);
      sections.push(`Input:\n${fence}\n${trimmedStdin}\n${fence}`);
    }
  }

  for (const file of options.files ?? []) {
    const body = file.content.replace(/\r\n/g, "\n").replace(/\n$/, "");
    const fence = chooseCodeFence(body);
    const lang = file.language || "";
    sections.push(`File: \`${file.path}\`\n${fence}${lang}\n${body}\n${fence}`);
  }

  const combined = sections.join("\n\n").trim();
  if (combined.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "Prompt cannot be empty.");
  }

  const totalBytes = Buffer.byteLength(combined, "utf8");
  if (totalBytes > maxTotalBytes) {
    throw new BridgeError(
      "INVALID_REQUEST",
      `Combined prompt size (${totalBytes} bytes) exceeds maximum (${maxTotalBytes} bytes).`,
    );
  }

  return combined;
}
