import { BridgeError } from "./errors.js";
import type { SerializedBridgeError } from "./errors.js";
import type { OutputFormat, PromptResult } from "./protocol.js";

function stripInlineMarkdown(line: string): string {
  let out = line;

  // Match exact-length backtick delimiters so nested backticks (e.g. ``a`b`` or `a``b`) never split early.
  const codeSpans: string[] = [];
  out = out.replace(/(?<!`)(`+)([\s\S]+?)(?<!`)\1(?!`)/g, (_match, _ticks, content: string) => {
    const trimmed = content.startsWith(" ") && content.endsWith(" ") && content.length > 2
      ? content.slice(1, -1)
      : content;
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(trimmed);
    return token;
  });

  // Images: ![alt](url) -> alt
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");

  // Links: [label](url) -> label (url) unless label equals url
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
    const cleanLabel = label.trim();
    const cleanUrl = url.trim();
    if (cleanLabel === cleanUrl || cleanUrl.length === 0) {
      return cleanLabel;
    }
    return `${cleanLabel} (${cleanUrl})`;
  });

  // Emphasis, bold, strikethrough
  out = out.replace(/(\*\*\*|___)([\s\S]+?)\1/g, "$2");
  out = out.replace(/(\*\*|__)([\s\S]+?)\1/g, "$2");
  out = out.replace(/~~([\s\S]+?)~~/g, "$1");
  out = out.replace(/(?<!\w)\*([^\s*](?:[^*]*[^\s*])?)\*(?!\w)/g, "$1");
  out = out.replace(/(?<!\w)_([^\s_](?:[^_]*[^\s_])?)_(?!\w)/g, "$1");

  // Unescape common markdown backslash escapes
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");

  // Restore inline code spans
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_match, idx: string) => {
    return codeSpans[Number(idx)] ?? "";
  });

  return out;
}

function isTableSeparatorLine(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function formatTableRow(line: string): string {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = trimmed
    .split(/(?<!\\)\|/)
    .map((cell) => stripInlineMarkdown(cell.replace(/\\\|/g, "|").trim()));
  return cells.join("\t");
}

export function markdownToPlainText(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";

    if (!inFence) {
      const openMatch = rawLine.match(/^\s*(`{3,}|~{3,})([^`~]*)$/);
      if (openMatch && openMatch[1]) {
        inFence = true;
        fenceChar = openMatch[1][0] ?? "`";
        fenceLen = openMatch[1].length;
        continue;
      }
    } else {
      const closePattern = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closePattern.test(rawLine)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        continue;
      }
      // Keep code block contents verbatim (without fence markers).
      output.push(rawLine);
      continue;
    }

    // Horizontal rules
    if (/^\s*(?:[-*_]\s*){3,}$/.test(rawLine)) {
      output.push("");
      continue;
    }

    // Table separator line (skip)
    if (isTableSeparatorLine(rawLine)) {
      continue;
    }

    // Table row
    if (/^\s*\|.+\|\s*$/.test(rawLine)) {
      output.push(formatTableRow(rawLine));
      continue;
    }

    // Headings
    const headingMatch = rawLine.match(/^\s*#{1,6}\s+(.*?)\s*#*$/);
    if (headingMatch && headingMatch[1] !== undefined) {
      output.push(stripInlineMarkdown(headingMatch[1].trim()));
      continue;
    }

    // Blockquotes (strip leading > markers)
    if (/^\s*>/.test(rawLine)) {
      const unquoted = rawLine.replace(/^\s*(?:>\s?)+/, "");
      output.push(stripInlineMarkdown(unquoted));
      continue;
    }

    // Unordered list items
    const ulMatch = rawLine.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ulMatch && ulMatch[1] !== undefined && ulMatch[2] !== undefined) {
      output.push(`${ulMatch[1]}- ${stripInlineMarkdown(ulMatch[2])}`);
      continue;
    }

    // Ordered list items
    const olMatch = rawLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (
      olMatch &&
      olMatch[1] !== undefined &&
      olMatch[2] !== undefined &&
      olMatch[3] !== undefined
    ) {
      output.push(`${olMatch[1]}${olMatch[2]}. ${stripInlineMarkdown(olMatch[3])}`);
      continue;
    }

    // Display math block delimiters
    if (/^\s*\$\$\s*$/.test(rawLine)) {
      continue;
    }

    output.push(stripInlineMarkdown(rawLine));
  }

  return output
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatPromptResult(result: PromptResult, format: OutputFormat): string {
  switch (format) {
    case "markdown":
      return result.markdown;
    case "text":
      return result.text;
    case "json":
      return JSON.stringify(result, null, 2);
  }
}

export function formatBridgeError(error: SerializedBridgeError, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify({ error }, null, 2);
  }

  const lines = [`Error [${error.code}]: ${error.message}`];
  if (error.hint) {
    lines.push(`Hint: ${error.hint}`);
  }
  if (error.diagnosticPath) {
    lines.push(`Diagnostic: ${error.diagnosticPath}`);
  }
  return lines.join("\n");
}

export function extractCodeOutput(result: PromptResult, index?: number): string {
  if (result.codeBlocks.length === 0) {
    throw new BridgeError("INVALID_REQUEST", "The response did not contain any fenced code blocks.");
  }

  if (index !== undefined) {
    if (!Number.isInteger(index) || index < 1 || index > result.codeBlocks.length) {
      throw new BridgeError(
        "INVALID_REQUEST",
        `Code block index ${index} is out of range (found ${result.codeBlocks.length} block${result.codeBlocks.length === 1 ? "" : "s"}).`,
      );
    }
    return result.codeBlocks[index - 1]!.code;
  }

  if (result.codeBlocks.length === 1) {
    return result.codeBlocks[0]!.code;
  }

  return result.codeBlocks.map((block) => block.code).join("\n\n");
}

export function chooseCodeFence(content: string): string {
  const matches = content.match(/`{3,}/g);
  if (!matches) {
    return "```";
  }
  const longest = matches.reduce((max, run) => Math.max(max, run.length), 0);
  return "`".repeat(longest + 1);
}

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  cs: "csharp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  c: "c",
  h: "c",
  hpp: "cpp",
  rb: "ruby",
  php: "php",
  swift: "swift",
  sh: "bash",
  bash: "bash",
  zsh: "zsh",
  ps1: "powershell",
  psm1: "powershell",
  bat: "batch",
  cmd: "batch",
  json: "json",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  xml: "xml",
  sql: "sql",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  md: "markdown",
  markdown: "markdown",
  dockerfile: "dockerfile",
  txt: "text",
};

export function inferCodeLanguage(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const lowerBase = base.toLowerCase();
  if (lowerBase === "dockerfile") {
    return "dockerfile";
  }
  const dotIdx = lowerBase.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === lowerBase.length - 1) {
    return "";
  }
  const ext = lowerBase.slice(dotIdx + 1);
  return EXTENSION_LANGUAGE_MAP[ext] ?? "";
}
