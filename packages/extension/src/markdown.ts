import { chooseCodeFence } from "@gemini-web-bridge/shared";
import type { CodeBlock } from "@gemini-web-bridge/shared";

const SKIP_TAGS = new Set([
  "button",
  "svg",
  "path",
  "mat-icon",
  "script",
  "style",
  "noscript",
  "template",
  "message-actions",
  "tts-control",
  "response-footer",
  "source-footnote",
  "sources-carousel-inline",
]);

const SKIP_CLASSES = [
  "code-block-decoration",
  "response-footer",
  "action-bar",
  "buttons-container",
  "tts-button",
  "copy-button",
  "sr-only",
  "cdk-visually-hidden",
];

function shouldSkipElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) {
    return true;
  }
  if (el.getAttribute("aria-hidden") === "true" && !el.classList.contains("katex")) {
    return true;
  }
  for (const cls of SKIP_CLASSES) {
    if (el.classList.contains(cls)) {
      return true;
    }
  }
  return false;
}

function formatInlineCode(text: string): string {
  const matches = text.match(/`+/g);
  const longest = matches ? matches.reduce((max, run) => Math.max(max, run.length), 0) : 0;
  const fence = "`".repeat(longest + 1);
  const needsPadding =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0);
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function normalizeLanguage(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "").replace(/^lang-/, "");
  if (!cleaned || cleaned === "code" || cleaned === "copy" || cleaned === "copy code") {
    return "";
  }
  // Keep standard identifier characters only.
  const token = cleaned.split(/\s+/)[0] ?? "";
  return token.replace(/[^a-z0-9_+#.-]/g, "");
}

function extractLanguageFromCodeBlock(container: Element, codeEl: Element | null): string {
  if (codeEl) {
    for (const cls of codeEl.classList) {
      if (cls.startsWith("language-") || cls.startsWith("lang-")) {
        const lang = normalizeLanguage(cls);
        if (lang) {
          return lang;
        }
      }
    }
    const dataLang = codeEl.getAttribute("data-language") ?? codeEl.getAttribute("data-lang");
    if (dataLang) {
      const lang = normalizeLanguage(dataLang);
      if (lang) {
        return lang;
      }
    }
  }

  const headerSelectors = [
    '[data-test-id="code-language"]',
    ".code-block-decoration span",
    ".code-block-header span",
    ".header span",
  ];
  for (const selector of headerSelectors) {
    const el = container.querySelector(selector);
    if (el && !el.closest("button")) {
      const lang = normalizeLanguage(el.textContent ?? "");
      if (lang) {
        return lang;
      }
    }
  }

  return "";
}

function normalizeCodeText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function extractKatex(el: Element): string | null {
  const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
  if (!annotation) {
    return null;
  }
  const tex = (annotation.textContent ?? "").trim();
  if (!tex) {
    return null;
  }
  const isDisplay =
    el.classList.contains("katex-display") ||
    el.closest(".katex-display") !== null ||
    el.tagName.toLowerCase() === "div";
  return isDisplay ? `$$\n${tex}\n$$` : `$${tex}$`;
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function cleanBlockSpacing(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const normalized: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const rawLine of lines) {
    if (!inFence) {
      const openMatch = rawLine.match(/^\s*(`{3,}|~{3,})([^`~]*)$/);
      if (openMatch && openMatch[1]) {
        inFence = true;
        fenceChar = openMatch[1][0] ?? "`";
        fenceLen = openMatch[1].length;
        normalized.push(rawLine.trimEnd());
        continue;
      }
      const trimmedRight = rawLine.replace(/[ \t]+$/, "");
      // Keep indentation on list items (e.g. "  - nested") while removing stray spaces left after stripped inline SVGs.
      if (/^\s*(?:[-*+]|\d+\.)\s+/.test(trimmedRight)) {
        normalized.push(trimmedRight);
      } else {
        normalized.push(trimmedRight.replace(/^[ \t]+/, ""));
      }
    } else {
      normalized.push(rawLine);
      const closePattern = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closePattern.test(rawLine)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }

  return normalized.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface MarkdownExtractionResult {
  markdown: string;
  codeBlocks: CodeBlock[];
}

export function extractMarkdownFromElement(root: Element): MarkdownExtractionResult {
  const codeBlocks: CodeBlock[] = [];

  function serializeCodeBlock(container: Element): string {
    const codeEl = container.querySelector("pre code") ?? container.querySelector("code");
    const preEl = container.querySelector("pre");
    const sourceEl = codeEl ?? preEl ?? container;
    const rawCode = normalizeCodeText(sourceEl.textContent ?? "");
    const language = extractLanguageFromCodeBlock(container, codeEl);
    const fence = chooseCodeFence(rawCode);
    codeBlocks.push({ language, code: rawCode });
    return `\n\n${fence}${language}\n${rawCode}\n${fence}\n\n`;
  }

  function serializeTable(table: Element): string {
    const rows: string[][] = [];
    const trList = table.querySelectorAll("tr");
    for (const tr of trList) {
      // Skip rows belonging to a nested table.
      if (tr.closest("table") !== table) {
        continue;
      }
      const cells: string[] = [];
      for (const child of tr.children) {
        const tag = child.tagName.toLowerCase();
        if (tag === "th" || tag === "td") {
          cells.push(escapeTableCell(serializeChildren(child, true)));
        }
      }
      if (cells.length > 0) {
        rows.push(cells);
      }
    }

    if (rows.length === 0) {
      return "";
    }

    const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const padRow = (row: string[]) => {
      const padded = row.slice();
      while (padded.length < colCount) {
        padded.push("");
      }
      return `| ${padded.join(" | ")} |`;
    };

    const header = rows[0] ?? [];
    const separator = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
    const body = rows.slice(1).map(padRow);
    return `\n\n${[padRow(header), separator, ...body].join("\n")}\n\n`;
  }

  function serializeList(listEl: Element, depth: number): string {
    const isOrdered = listEl.tagName.toLowerCase() === "ol";
    const startAttr = Number.parseInt(listEl.getAttribute("start") ?? "1", 10);
    let index = Number.isFinite(startAttr) ? startAttr : 1;
    const indent = "  ".repeat(depth);
    const lines: string[] = [];

    for (const child of listEl.children) {
      if (child.tagName.toLowerCase() !== "li") {
        continue;
      }
      const marker = isOrdered ? `${index}.` : "-";
      index += 1;

      const inlineParts: string[] = [];
      const nestedBlocks: string[] = [];

      for (const liChild of child.childNodes) {
        if (liChild.nodeType === 1) {
          const el = liChild as Element;
          const tag = el.tagName.toLowerCase();
          if (tag === "ul" || tag === "ol") {
            nestedBlocks.push(serializeList(el, depth + 1));
            continue;
          }
          if (tag === "code-block" || tag === "pre") {
            nestedBlocks.push(indentBlock(serializeCodeBlock(el).trim(), `${indent}  `));
            continue;
          }
          if (tag === "p") {
            const pText = serializeChildren(el, true).trim();
            if (pText) {
              inlineParts.push(pText);
            }
            continue;
          }
        }
        const piece = serializeNode(liChild, true);
        if (piece) {
          inlineParts.push(piece);
        }
      }

      const head = inlineParts.join("").replace(/[ \t]+/g, " ").trim();
      lines.push(`${indent}${marker} ${head}`.trimEnd());
      for (const nested of nestedBlocks) {
        if (nested.trim()) {
          lines.push(nested);
        }
      }
    }

    return depth === 0 ? `\n\n${lines.join("\n")}\n\n` : lines.join("\n");
  }

  function indentBlock(text: string, prefix: string): string {
    return text
      .split("\n")
      .map((line) => (line.length > 0 ? `${prefix}${line}` : ""))
      .join("\n");
  }

  function serializeChildren(parent: Node, inlineContext: boolean): string {
    let result = "";
    for (const child of parent.childNodes) {
      result += serializeNode(child, inlineContext);
    }
    return result;
  }

  function serializeNode(node: Node, inlineContext: boolean): string {
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      return inlineContext ? collapseInlineWhitespace(text) : text;
    }

    if (node.nodeType !== 1) {
      return "";
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (shouldSkipElement(el)) {
      return "";
    }

    if (el.classList.contains("katex-display")) {
      const math = extractKatex(el);
      return math ? `\n\n${math}\n\n` : "";
    }
    if (el.classList.contains("katex")) {
      const math = extractKatex(el);
      return math ?? "";
    }

    if (tag === "code-block") {
      return serializeCodeBlock(el);
    }

    if (tag === "pre") {
      if (el.closest("code-block") !== null) {
        return "";
      }
      return serializeCodeBlock(el);
    }

    if (tag === "code") {
      const raw = (el.textContent ?? "").replace(/\r?\n/g, " ");
      return formatInlineCode(raw);
    }

    if (tag === "br") {
      return "\n";
    }

    if (tag === "hr") {
      return "\n\n---\n\n";
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const content = serializeChildren(el, true).trim();
      return content ? `\n\n${"#".repeat(level)} ${content}\n\n` : "";
    }

    if (tag === "p") {
      const content = serializeChildren(el, true).trim();
      return content ? `\n\n${content}\n\n` : "";
    }

    if (tag === "blockquote") {
      const inner = cleanBlockSpacing(serializeChildren(el, false));
      if (!inner) {
        return "";
      }
      const quoted = inner
        .split("\n")
        .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }

    if (tag === "ul" || tag === "ol") {
      return serializeList(el, 0);
    }

    if (tag === "table") {
      return serializeTable(el);
    }

    if (tag === "strong" || tag === "b") {
      const content = serializeChildren(el, true).trim();
      return content ? `**${content}**` : "";
    }

    if (tag === "em" || tag === "i") {
      const content = serializeChildren(el, true).trim();
      return content ? `*${content}*` : "";
    }

    if (tag === "del" || tag === "s") {
      const content = serializeChildren(el, true).trim();
      return content ? `~~${content}~~` : "";
    }

    if (tag === "a") {
      const href = (el.getAttribute("href") ?? "").trim();
      const label = serializeChildren(el, true).trim();
      if (!href || href.startsWith("javascript:")) {
        return label;
      }
      return `[${label || href}](${href})`;
    }

    if (tag === "img") {
      const alt = (el.getAttribute("alt") ?? "").trim();
      const src = (el.getAttribute("src") ?? "").trim();
      return src ? `![${alt}](${src})` : alt;
    }

    return serializeChildren(el, inlineContext);
  }

  const raw = serializeChildren(root, false);
  return {
    markdown: cleanBlockSpacing(raw),
    codeBlocks,
  };
}
