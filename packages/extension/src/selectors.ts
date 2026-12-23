import { MAX_DIAGNOSTIC_HTML_BYTES } from "@gemini-web-bridge/shared";
import type { DiagnosticSnapshot, SelectorCheckItem } from "@gemini-web-bridge/shared";

export const SELECTORS_VERSION = "2026-12-23.1";

export const SELECTOR_GROUPS = {
  composer: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"][aria-label*="prompt" i]',
    'div[contenteditable="true"][aria-label*="Enter" i]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="Ask" i]',
  ],
  sendButton: [
    'button.send-button',
    'button[aria-label*="Send message" i]',
    'button[aria-label="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[data-test-id="send-button"]',
    'button[mattooltip*="Send" i]',
  ],
  stopButton: [
    'button.stop-button',
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[data-test-id="stop-button"]',
    'button[mattooltip*="Stop" i]',
  ],
  responseTurn: [
    "model-response",
    '[data-test-id="model-response"]',
    'message-content.model-response-text',
    ".model-response-text",
    '[data-message-author-role="model"]',
  ],
  responseContent: [
    "message-content .markdown",
    ".markdown.markdown-main-panel",
    ".model-response-text .markdown",
    ".markdown",
    "message-content",
  ],
  responseCompletedActions: [
    "message-actions",
    '[data-test-id="response-actions"]',
    'button[aria-label*="Copy response" i]',
    'button[aria-label*="Copy" i]',
    'button[aria-label*="Good response" i]',
    'button[aria-label*="Thumbs up" i]',
    'button[aria-label*="Show more options" i]',
  ],
  streamingIndicator: [
    ".loading-spinner",
    '[data-test-id="loading-indicator"]',
    'mat-progress-spinner',
    '[role="progressbar"]',
    '.response-container.loading',
    'model-response[aria-busy="true"]',
    '.pending-response',
  ],
  newChatButton: [
    'a[href="/app"][aria-label*="New chat" i]',
    'button[aria-label*="New chat" i]',
    '[data-test-id="new-chat-button"]',
    'a[data-test-id="expanded-button"][href="/app"]',
  ],
  modelSwitcherButton: [
    'button[data-test-id="bard-mode-menu-button"]',
    "bard-mode-switcher button",
    "model-switcher button",
    "button.input-area-switch",
    'button[aria-label*="model" i][aria-haspopup]',
    'button[aria-label*="mode" i][aria-haspopup]',
    'button[aria-haspopup="menu"][class*="mode"]',
    'button[aria-haspopup="listbox"]',
  ],
  modelMenuContainer: [
    'gem-menu[data-test-id="gem-mode-menu"]',
    'gem-menu[role="menu"]',
    '.cdk-overlay-pane [role="menu"]',
    ".cdk-overlay-pane .mat-mdc-menu-panel",
    '.cdk-overlay-pane [role="listbox"]',
    '[data-test-id="bard-mode-menu"]',
    'gem-popover [role="menu"]',
    'gem-popover [role="listbox"]',
    ".cdk-overlay-pane .bard-mode-list-container",
    '[role="menu"]',
  ],
  modelMenuItem: [
    'gem-menu-item[data-test-id^="bard-mode-option"]',
    '[data-test-id^="bard-mode-option"]',
    'gem-menu-item[role="menuitemradio"]',
    '[role="menuitemradio"]',
    '[role="menuitem"]',
    '[role="option"]',
    "button.mat-mdc-menu-item",
  ],
  thinkingLevelContainer: [
    '[data-test-id*="thinking" i]',
    '[aria-label*="thinking" i]',
    "mat-button-toggle-group",
    '[role="radiogroup"]',
    '[role="tablist"]',
    ".thinking-level-selector",
  ],
  thinkingLevelOption: [
    '[data-test-id*="thinking" i] button',
    '[data-test-id*="thinking" i] [role="radio"]',
    "mat-button-toggle button",
    "mat-button-toggle",
    '[role="radiogroup"] [role="radio"]',
    '[role="radiogroup"] button',
    '[role="tablist"] [role="tab"]',
    "mat-chip-option",
  ],
  signedOutIndicators: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/signin"]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="Sign in" i]',
    '[data-test-id="sign-in-button"]',
  ],
  alertContainers: [
    '[role="alert"]',
    '[role="dialog"]',
    "mat-snack-bar-container",
    ".mat-mdc-snack-bar-container",
    ".error-banner",
    ".banner-message",
    '[data-test-id="rate-limit-banner"]',
  ],
} as const;

export type SelectorKey = keyof typeof SELECTOR_GROUPS;

export const REQUIRED_UI_CHECK_KEYS: readonly SelectorKey[] = [
  "composer",
  "sendButton",
  "stopButton",
  "responseTurn",
  "responseContent",
  "responseCompletedActions",
  "newChatButton",
];

export interface ElementMatch {
  element: Element;
  matchedSelector: string;
}

export interface ElementsMatch {
  elements: Element[];
  matchedSelector: string | null;
}

function hasDocumentLayout(doc: Document): boolean {
  const body = doc.body;
  if (!body || typeof body.getBoundingClientRect !== "function") {
    return false;
  }
  const rect = body.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

export function isVisible(el: Element): boolean {
  if (!el.isConnected) {
    return false;
  }

  const doc = el.ownerDocument;
  const view = doc?.defaultView;

  let current: Element | null = el;
  while (current) {
    if (current.hasAttribute("hidden")) {
      return false;
    }
    if (current.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (view) {
      const style = view.getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
    }
    current = current.parentElement;
  }

  if (doc && hasDocumentLayout(doc)) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return false;
    }
  }

  return true;
}

export function queryFirst(
  root: ParentNode,
  selectors: readonly string[],
  requireVisible = true,
): ElementMatch | null {
  for (const selector of selectors) {
    let nodes: NodeListOf<Element>;
    try {
      nodes = root.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (const node of nodes) {
      if (!requireVisible || isVisible(node)) {
        return { element: node, matchedSelector: selector };
      }
    }
  }
  return null;
}

export function queryAllFirstMatch(
  root: ParentNode,
  selectors: readonly string[],
): ElementsMatch {
  for (const selector of selectors) {
    let nodes: NodeListOf<Element>;
    try {
      nodes = root.querySelectorAll(selector);
    } catch {
      continue;
    }
    if (nodes.length > 0) {
      return {
        elements: Array.from(nodes),
        matchedSelector: selector,
      };
    }
  }
  return { elements: [], matchedSelector: null };
}

const EXCLUDED_MODEL_SWITCHER_ANCESTORS =
  'bard-sidenav, side-navigation-v2, [data-test-id="actions-menu-button"], [data-test-id="actions-menu-icon"], project-list-item-menu';

export function isExcludedModelSwitcherElement(el: Element): boolean {
  if (el.closest(EXCLUDED_MODEL_SWITCHER_ANCESTORS) !== null) {
    return true;
  }
  const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
  return /^more options\b/i.test(ariaLabel);
}

export function queryModelSwitcher(
  root: ParentNode,
  requireVisible = true,
): ElementMatch | null {
  for (const selector of SELECTOR_GROUPS.modelSwitcherButton) {
    let nodes: NodeListOf<Element>;
    try {
      nodes = root.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (const node of nodes) {
      if (isExcludedModelSwitcherElement(node)) {
        continue;
      }
      if (!requireVisible || isVisible(node)) {
        return { element: node, matchedSelector: selector };
      }
    }
  }
  return null;
}

export function getResponseTurns(doc: Document): ElementsMatch {
  return queryAllFirstMatch(doc, SELECTOR_GROUPS.responseTurn);
}

export function getResponseContentElement(turn: Element): ElementMatch | null {
  const match = queryFirst(turn, SELECTOR_GROUPS.responseContent, false);
  if (match) {
    return match;
  }
  return { element: turn, matchedSelector: "(turn-fallback)" };
}

export function isButtonDisabled(el: Element): boolean {
  if (el.hasAttribute("disabled")) {
    return true;
  }
  if (el.getAttribute("aria-disabled") === "true") {
    return true;
  }
  if ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) {
    return true;
  }
  return false;
}

export function detectAuthRequired(doc: Document, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "accounts.google.com") {
      return true;
    }
    if (parsed.hostname.endsWith(".google.com") && parsed.pathname.includes("/ServiceLogin")) {
      return true;
    }
  } catch {
    // Ignore malformed URLs and rely on DOM inspection.
  }

  const hasComposer = queryFirst(doc, SELECTOR_GROUPS.composer, true) !== null;
  if (hasComposer) {
    return false;
  }

  const signedOut = queryFirst(doc, SELECTOR_GROUPS.signedOutIndicators, true);
  if (signedOut) {
    return true;
  }

  const bodyText = doc.body?.textContent ?? "";
  if (/sign in to continue|sign in with google/i.test(bodyText) && !hasComposer) {
    return true;
  }

  return false;
}

const CHALLENGE_TEXT_PATTERN =
  /verify (that )?it'?s you|verify you are human|unusual traffic|not a robot|complete the security check|additional verification required/i;

export function detectChallengeRequired(doc: Document, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (
      parsed.hostname === "accounts.google.com" &&
      parsed.pathname.includes("/signin/challenge")
    ) {
      return true;
    }
    if (parsed.hostname.endsWith("google.com") && parsed.pathname.startsWith("/sorry")) {
      return true;
    }
  } catch {
    // Ignore malformed URLs.
  }

  if (doc.querySelector("#captcha-form, form[action*='sorry']")) {
    return true;
  }

  const recaptchaIframes = doc.querySelectorAll(
    'iframe[src*="recaptcha"], iframe[title*="recaptcha" i], iframe[src*="challenge"]',
  );
  for (const iframe of recaptchaIframes) {
    if (isVisible(iframe)) {
      return true;
    }
  }

  const alertContainers = queryAllFirstMatch(doc, SELECTOR_GROUPS.alertContainers).elements;
  for (const container of alertContainers) {
    if (isVisible(container) && CHALLENGE_TEXT_PATTERN.test(container.textContent ?? "")) {
      return true;
    }
  }

  const title = doc.title ?? "";
  if (/unusual traffic|verify it'?s you/i.test(title)) {
    return true;
  }

  return false;
}

const RATE_LIMIT_PATTERN =
  /reached your limit|you'?ve reached the limit|too many requests|try again later|rate limit|temporarily unavailable|quota exceeded|usage limit/i;

export function detectRateLimited(doc: Document): string | null {
  const containers = queryAllFirstMatch(doc, SELECTOR_GROUPS.alertContainers).elements;
  for (const container of containers) {
    if (!isVisible(container)) {
      continue;
    }
    const text = (container.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length > 0 && RATE_LIMIT_PATTERN.test(text)) {
      return text.slice(0, 300);
    }
  }
  return null;
}

export function parseConversationIdFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "gemini.google.com") {
      return null;
    }
    const match = parsed.pathname.match(/^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]+)\/?$/);
    return match && match[1] ? match[1] : null;
  } catch {
    return null;
  }
}

export function checkSelectors(doc: Document): SelectorCheckItem[] {
  const results: SelectorCheckItem[] = [];
  for (const [key, selectors] of Object.entries(SELECTOR_GROUPS)) {
    if (key === "modelSwitcherButton") {
      let matchedSelector: string | null = null;
      let count = 0;
      for (const selector of selectors) {
        let nodes: NodeListOf<Element>;
        try {
          nodes = doc.querySelectorAll(selector);
        } catch {
          continue;
        }
        const filtered = Array.from(nodes).filter((el) => !isExcludedModelSwitcherElement(el));
        if (filtered.length > 0) {
          matchedSelector = selector;
          count = filtered.length;
          break;
        }
      }
      const visible = queryModelSwitcher(doc, true);
      results.push({
        key,
        matched: visible !== null || count > 0,
        matchedSelector: visible?.matchedSelector ?? matchedSelector,
        count,
      });
      continue;
    }
    const all = queryAllFirstMatch(doc, selectors);
    const visible = queryFirst(doc, selectors, true);
    results.push({
      key,
      matched: visible !== null || all.elements.length > 0,
      matchedSelector: visible?.matchedSelector ?? all.matchedSelector,
      count: all.elements.length,
    });
  }
  return results;
}

function isContentEditableElement(el: Element): boolean {
  if (!el.hasAttribute("contenteditable")) {
    return false;
  }
  const value = (el.getAttribute("contenteditable") ?? "").trim().toLowerCase();
  return value === "" || value === "true" || value === "plaintext-only";
}

function redactElementIfSensitive(el: Element): void {
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea") {
    el.removeAttribute("value");
    if (tag === "textarea") {
      el.textContent = "[redacted]";
    }
    return;
  }
  if (isContentEditableElement(el)) {
    el.textContent = "[redacted]";
  }
}

function sanitizeNodeHtml(node: Element): string {
  const clone = node.cloneNode(true) as Element;
  for (const noisy of clone.querySelectorAll("script, style, noscript, svg path")) {
    noisy.remove();
  }
  // Redact input values, textareas, and contenteditable drafts so unsent prompts/code are never saved.
  redactElementIfSensitive(clone);
  for (const sensitive of clone.querySelectorAll("input, textarea, [contenteditable]")) {
    redactElementIfSensitive(sensitive);
  }
  return clone.outerHTML;
}

function buildModelMenuContextHtml(doc: Document): string {
  const maxPrefixBytes = Math.floor(MAX_DIAGNOSTIC_HTML_BYTES / 2);
  const collected: Element[] = [];
  const addUnique = (el: Element | null | undefined) => {
    if (!el) {
      return;
    }
    if (collected.some((existing) => existing === el || existing.contains(el))) {
      return;
    }
    // Remove previously collected descendants if a parent container is added later.
    for (let i = collected.length - 1; i >= 0; i -= 1) {
      if (el.contains(collected[i]!)) {
        collected.splice(i, 1);
      }
    }
    collected.push(el);
  };

  const switcher = queryModelSwitcher(doc, false)?.element;
  if (switcher) {
    const parent = switcher.parentElement;
    if (parent && parent.outerHTML.length <= 8_192) {
      addUnique(parent);
    } else {
      addUnique(switcher);
    }
    const controlled = `${switcher.getAttribute("aria-controls") ?? ""} ${switcher.getAttribute("aria-owns") ?? ""}`
      .split(/\s+/)
      .filter(Boolean);
    for (const id of controlled) {
      addUnique(doc.getElementById(id));
    }
  }

  const inputArea =
    doc.querySelector("input-area-v2") ??
    doc.querySelector(".input-area-container") ??
    queryFirst(doc, SELECTOR_GROUPS.composer, false)?.element.closest("fieldset, form, .input-area");
  if (inputArea) {
    addUnique(inputArea);
  }

  const overlayContainer = doc.querySelector(".cdk-overlay-container");
  if (overlayContainer && overlayContainer.children.length > 0 && isVisible(overlayContainer)) {
    addUnique(overlayContainer);
  }

  for (const popover of doc.querySelectorAll("gem-popover")) {
    if (popover.children.length > 0 && isVisible(popover)) {
      addUnique(popover);
    }
  }

  for (const menu of doc.querySelectorAll('[role="menu"], [role="listbox"]')) {
    if (isVisible(menu)) {
      addUnique(menu);
    }
  }

  if (collected.length === 0) {
    return "";
  }

  const parts = collected.map((el) => sanitizeNodeHtml(el));
  const combined = parts.join("\n<!-- next-context -->\n");
  const trimmed =
    combined.length > maxPrefixBytes
      ? `${combined.slice(0, maxPrefixBytes)}\n<!-- context truncated -->`
      : combined;
  return `<!-- model-menu-context -->\n${trimmed}\n`;
}

function sanitizeHtmlExcerpt(doc: Document): string {
  const root = doc.querySelector("main") ?? doc.body ?? doc.documentElement;
  if (!root) {
    return "";
  }

  const contextHtml = buildModelMenuContextHtml(doc);
  const rootClone = root.cloneNode(true) as Element;
  for (const sidenav of rootClone.querySelectorAll("side-navigation-v2, bard-sidenav")) {
    sidenav.remove();
  }
  const mainHtml = sanitizeNodeHtml(rootClone);
  const remainingBudget = Math.max(0, MAX_DIAGNOSTIC_HTML_BYTES - contextHtml.length);
  const trimmedMain =
    mainHtml.length > remainingBudget
      ? `${mainHtml.slice(0, remainingBudget)}\n<!-- truncated -->`
      : mainHtml;

  return `${contextHtml}${trimmedMain}`;
}

export function captureDiagnosticSnapshot(
  doc: Document,
  url: string,
  reason: string,
): DiagnosticSnapshot {
  const selectors: Record<string, string | null> = {};
  for (const [key, list] of Object.entries(SELECTOR_GROUPS)) {
    const match = queryFirst(doc, list, true) ?? queryFirst(doc, list, false);
    selectors[key] = match?.matchedSelector ?? null;
  }

  return {
    capturedAt: new Date().toISOString(),
    url,
    reason,
    selectors,
    htmlExcerpt: sanitizeHtmlExcerpt(doc),
  };
}
