import { BridgeError, isThinkingLevel, normalizeThinkingLevel } from "@gemini-web-bridge/shared";
import type {
  ModelOption,
  ModelsResult,
  ThinkingLevel,
  ThinkingLevelOption,
} from "@gemini-web-bridge/shared";
import {
  SELECTOR_GROUPS,
  isButtonDisabled,
  isVisible,
  queryAllFirstMatch,
  queryFirst,
} from "./selectors.js";

export interface ModelActionOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface ModelAndThinkingResult {
  model: string | null;
  thinkingLevel: ThinkingLevel | null;
}

interface ParsedModelItem {
  element: Element;
  option: ModelOption;
}

interface ParsedThinkingItem {
  kind: "button" | "slider";
  element: Element;
  option: ThinkingLevelOption;
  sliderValue?: string;
}

const BADGE_LABEL_PATTERN = /^(?:new|beta|preview|experimental|alpha)$/i;
const CHECK_ICON_NAMES = new Set(["check", "check_circle", "done", "radio_button_checked"]);
const THINKING_LABEL_PATTERN = /^(?:thinking(?:\s+level)?\s*[:\-]?\s*)?(low|medium|high)\b/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEffectivelyVisible(el: Element): boolean {
  if (!isVisible(el)) {
    return false;
  }
  const view = el.ownerDocument?.defaultView;
  if (view) {
    let current: Element | null = el;
    while (current) {
      const style = view.getComputedStyle(current);
      if (style.opacity === "0") {
        return false;
      }
      current = current.parentElement;
    }
  }
  return true;
}

function isBadgeElement(el: Element): boolean {
  // Only remove leaf badge chips (e.g. "New", "Beta"). Never match wrapper classes like
  // Angular Material's `mat-badge`, `with-pill-ui`, or `label-and-badge`.
  if (el.children.length !== 0) {
    return false;
  }
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  return BADGE_LABEL_PATTERN.test(text);
}

function stripNoiseFromClone(root: Element): void {
  const selectors = [
    "mat-icon",
    "svg",
    '[aria-hidden="true"]',
    ".mat-icon",
    "mat-button-toggle-group",
    '[role="radiogroup"]',
    '[data-test-id*="thinking" i]',
  ];
  for (const selector of selectors) {
    for (const node of root.querySelectorAll(selector)) {
      node.remove();
    }
  }
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (el.parentNode && isBadgeElement(el)) {
      el.remove();
    }
  }
}

function collectTextSegmentsFromElement(root: Element): string[] {
  const clone = root.cloneNode(true) as Element;
  stripNoiseFromClone(clone);

  const segments: string[] = [];
  const pushText = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned) {
      return;
    }
    if (BADGE_LABEL_PATTERN.test(cleaned)) {
      return;
    }
    segments.push(cleaned);
  };

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      pushText(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      return;
    }
    if (el.children.length === 0) {
      pushText(el.textContent ?? "");
      return;
    }
    for (const child of el.childNodes) {
      walk(child);
    }
  };

  walk(clone);
  return segments;
}

function extractCleanText(el: Element): string {
  return collectTextSegmentsFromElement(el).join(" ").replace(/\s+/g, " ").trim();
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function clickElement(el: Element, doc: Document): void {
  const view = doc.defaultView;
  if (view && el instanceof view.HTMLElement) {
    el.click();
    return;
  }
  el.dispatchEvent(
    new (view?.MouseEvent ?? MouseEvent)("click", { bubbles: true, cancelable: true }),
  );
}

function closeMenu(doc: Document, switcher?: Element | null): void {
  const view = doc.defaultView;
  const KeyboardEventCtor = view?.KeyboardEvent ?? KeyboardEvent;
  const sendEscape = () => {
    doc.dispatchEvent(
      new KeyboardEventCtor("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    doc.body?.dispatchEvent(
      new KeyboardEventCtor("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  };
  sendEscape();
  // Send a second Escape in case a nested thinking submenu absorbed the first one.
  sendEscape();
  const backdrop = doc.querySelector(".cdk-overlay-backdrop");
  if (backdrop && isVisible(backdrop)) {
    clickElement(backdrop, doc);
  }
  if (switcher && switcher.getAttribute("aria-expanded") === "true") {
    clickElement(switcher, doc);
  }
}

export function readCurrentModelLabel(doc: Document): string | null {
  const match = queryFirst(doc, SELECTOR_GROUPS.modelSwitcherButton, true);
  if (!match) {
    return null;
  }
  const text = extractCleanText(match.element);
  return text.length > 0 ? text : null;
}

function hasVisibleCheckIcon(el: Element): boolean {
  const icons = el.querySelectorAll("mat-icon, [data-mat-icon-name], [fonticon]");
  for (const icon of icons) {
    if (!isEffectivelyVisible(icon)) {
      continue;
    }
    const candidates = [
      (icon.textContent ?? "").trim().toLowerCase(),
      (icon.getAttribute("fonticon") ?? "").trim().toLowerCase(),
      (icon.getAttribute("data-mat-icon-name") ?? "").trim().toLowerCase(),
    ];
    if (candidates.some((name) => CHECK_ICON_NAMES.has(name))) {
      return true;
    }
  }
  return false;
}

function isSelectedAttribute(el: Element): boolean {
  return (
    el.getAttribute("aria-checked") === "true" ||
    el.getAttribute("aria-selected") === "true" ||
    el.getAttribute("aria-pressed") === "true" ||
    el.classList.contains("selected") ||
    el.classList.contains("active") ||
    el.classList.contains("mat-button-toggle-checked") ||
    el.classList.contains("mdc-evolution-chip--selected") ||
    el.getAttribute("data-selected") === "true"
  );
}

// Live Gemini appends the active thinking level to the switcher button (e.g. "Neon High").
function matchesModelSwitcherLabel(switcherLabel: string | null, modelName: string): boolean {
  if (!switcherLabel) {
    return false;
  }
  const labelLower = switcherLabel.trim().toLowerCase();
  const modelLower = modelName.trim().toLowerCase();
  if (labelLower === modelLower) {
    return true;
  }
  if (!labelLower.startsWith(`${modelLower} `)) {
    return false;
  }
  const suffix = labelLower.slice(modelLower.length).trim();
  return isThinkingLevel(suffix);
}

function isModelOptionSelected(el: Element, name: string, currentModel: string | null): boolean {
  if (isSelectedAttribute(el)) {
    return true;
  }
  if (hasVisibleCheckIcon(el)) {
    return true;
  }
  if (matchesModelSwitcherLabel(currentModel, name)) {
    return true;
  }
  return false;
}

function isThinkingElementSelected(el: Element): boolean {
  const parent = el.closest("mat-button-toggle, mat-chip-option, [role='radio'], [role='tab']");
  if (isSelectedAttribute(el) || hasVisibleCheckIcon(el)) {
    return true;
  }
  if (parent && parent !== el && (isSelectedAttribute(parent) || hasVisibleCheckIcon(parent))) {
    return true;
  }
  return false;
}

function isThinkingElementDisabled(el: Element): boolean {
  const parent = el.closest("mat-button-toggle, mat-chip-option");
  return isButtonDisabled(el) || (parent !== null && parent !== el && isButtonDisabled(parent));
}

function isLockedModelOption(el: Element): boolean {
  const modeId = (el.getAttribute("data-mode-id") ?? "").trim().toLowerCase();
  if (modeId.startsWith("upsell_")) {
    return true;
  }
  const icons = el.querySelectorAll("mat-icon, [data-mat-icon-name], [fonticon]");
  for (const icon of icons) {
    if (!isEffectivelyVisible(icon)) {
      continue;
    }
    const candidates = [
      (icon.textContent ?? "").trim().toLowerCase(),
      (icon.getAttribute("fonticon") ?? "").trim().toLowerCase(),
      (icon.getAttribute("data-mat-icon-name") ?? "").trim().toLowerCase(),
    ];
    if (candidates.some((name) => name === "lock" || name === "lock_outline")) {
      return true;
    }
  }
  return false;
}

function parseMenuItem(el: Element, currentModel: string | null): ParsedModelItem | null {
  const titleEl = el.querySelector(
    '.mode-title, .option-title, .title, [data-test-id="mode-title"], .mdc-list-item__primary-text > span:first-child',
  );
  const descEl = el.querySelector(
    '.mode-desc, .option-desc, .description, .subtitle, [data-test-id="mode-description"], .mdc-list-item__secondary-text',
  );

  let name = titleEl ? extractCleanText(titleEl) : "";
  let description = descEl ? extractCleanText(descEl) : "";

  if (!name) {
    const segments = collectTextSegmentsFromElement(el);
    if (segments.length === 0) {
      return null;
    }
    if (segments.length === 1) {
      name = segments[0]!;
    } else {
      const currentIdx = currentModel
        ? segments.findIndex((seg) => matchesModelSwitcherLabel(currentModel, seg))
        : -1;
      if (currentIdx !== -1) {
        name = segments[currentIdx]!;
        description = segments.filter((_, idx) => idx !== currentIdx).join(" ");
      } else {
        const first = segments[0]!;
        const last = segments[segments.length - 1]!;
        const firstWords = countWords(first);
        const lastWords = countWords(last);
        // Gemini often renders subtitle first and short model label last:
        // e.g. ["Everyday help", "Helium"], ["Deeper analysis", "Neon"], ["Code and complex work", "Carbon"].
        if (firstWords >= 2 && lastWords <= 2 && lastWords < firstWords) {
          name = last;
          description = segments.slice(0, -1).join(" ");
        } else {
          name = first;
          description = segments.slice(1).join(" ");
        }
      }
    }
  }

  if (!name) {
    return null;
  }

  return {
    element: el,
    option: {
      name,
      description,
      selected: isModelOptionSelected(el, name, currentModel),
      disabled: isButtonDisabled(el) || isLockedModelOption(el),
    },
  };
}

function matchThinkingLevelFromElement(el: Element): { level: ThinkingLevel; label: string } | null {
  const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
  const ariaMatch = ariaLabel.match(THINKING_LABEL_PATTERN);
  if (ariaMatch && ariaMatch[1]) {
    const level = normalizeThinkingLevel(ariaMatch[1]);
    if (level) {
      return { level, label: ariaMatch[1] };
    }
  }

  const dataTestId = (el.getAttribute("data-test-id") ?? "").toLowerCase();
  const dataMatch = dataTestId.match(/thinking[-_](low|medium|high)/);
  if (dataMatch && dataMatch[1]) {
    const level = normalizeThinkingLevel(dataMatch[1]);
    if (level) {
      const label = extractCleanText(el) || level;
      return { level, label };
    }
  }

  const segments = collectTextSegmentsFromElement(el);
  if (segments.length > 0 && segments.length <= 2) {
    const first = segments[0]!;
    if (/^(?:low|medium|high)$/i.test(first)) {
      const level = normalizeThinkingLevel(first);
      if (level) {
        return { level, label: first };
      }
    }
  }

  return null;
}

function findThinkingLevelItems(menuRoot: ParentNode): ParsedThinkingItem[] {
  const candidates = menuRoot.querySelectorAll(
    'gem-menu-item, button, [role="radio"], [role="menuitemradio"], [role="menuitem"], [role="option"], [role="tab"], mat-button-toggle, mat-chip-option, label, [tabindex="0"], [data-test-id*="thinking" i] *',
  );

  const matchedRaw: Array<{ el: Element; level: ThinkingLevel; label: string }> = [];
  for (const el of candidates) {
    if (!isVisible(el)) {
      continue;
    }
    const found = matchThinkingLevelFromElement(el);
    if (found) {
      matchedRaw.push({ el, ...found });
    }
  }

  // Prefer innermost clickable element (e.g., <button> inside <mat-button-toggle>).
  const innermost = matchedRaw.filter(
    (entry) => !matchedRaw.some((other) => other.el !== entry.el && entry.el.contains(other.el)),
  );

  const byLevel = new Map<ThinkingLevel, ParsedThinkingItem>();
  for (const entry of innermost) {
    if (byLevel.has(entry.level)) {
      continue;
    }
    byLevel.set(entry.level, {
      kind: "button",
      element: entry.el,
      option: {
        level: entry.level,
        label: entry.label,
        selected: isThinkingElementSelected(entry.el),
        disabled: isThinkingElementDisabled(entry.el),
      },
    });
  }

  if (byLevel.size > 0) {
    return Array.from(byLevel.values());
  }

  // Fallback: range slider mapping min/mid/max to low/medium/high.
  const slider = menuRoot.querySelector('input[type="range"], [role="slider"]');
  if (slider && isVisible(slider)) {
    const min = Number(slider.getAttribute("min") ?? slider.getAttribute("aria-valuemin") ?? "0");
    const max = Number(slider.getAttribute("max") ?? slider.getAttribute("aria-valuemax") ?? "2");
    const currentRaw =
      "value" in slider
        ? Number((slider as HTMLInputElement).value)
        : Number(slider.getAttribute("aria-valuenow") ?? String(min));
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      const mid = min + (max - min) / 2;
      const values: Array<{ level: ThinkingLevel; val: number }> = [
        { level: "low", val: min },
        { level: "medium", val: mid },
        { level: "high", val: max },
      ];
      return values.map(({ level, val }) => ({
        kind: "slider",
        element: slider,
        sliderValue: String(val),
        option: {
          level,
          label: level,
          selected: Math.abs(currentRaw - val) < 0.01,
          disabled: isButtonDisabled(slider),
        },
      }));
    }
  }

  return [];
}

function hasMenuContent(root: ParentNode): boolean {
  const thinkingItems = findThinkingLevelItems(root);
  if (thinkingItems.length > 0) {
    return true;
  }
  const itemMatches = queryAllFirstMatch(root, SELECTOR_GROUPS.modelMenuItem).elements;
  return itemMatches.some((el) => isVisible(el));
}

function resolveControlledMenu(doc: Document, switcher: Element): Element | null {
  const ids = `${switcher.getAttribute("aria-controls") ?? ""} ${switcher.getAttribute("aria-owns") ?? ""}`
    .split(/\s+/)
    .filter(Boolean);
  for (const id of ids) {
    const el = doc.getElementById(id);
    if (el && isVisible(el)) {
      return el;
    }
  }
  return null;
}

function collectVisibleMenus(doc: Document): Element[] {
  const results: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element) => {
    if (!seen.has(el) && isVisible(el)) {
      seen.add(el);
      results.push(el);
    }
  };

  for (const selector of SELECTOR_GROUPS.modelMenuContainer) {
    let nodes: NodeListOf<Element>;
    try {
      nodes = doc.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (const node of nodes) {
      add(node);
    }
  }
  for (const popover of doc.querySelectorAll("gem-popover")) {
    if (popover.children.length > 0) {
      add(popover);
    }
  }
  for (const overlay of doc.querySelectorAll(".cdk-overlay-pane")) {
    if (overlay.children.length > 0) {
      add(overlay);
    }
  }
  return results;
}

function getThinkingSearchRoot(menuRoot: Element): Element {
  return menuRoot.closest("gem-popover, .cdk-overlay-pane, .mat-mdc-menu-panel, [popover]") ?? menuRoot;
}

function findMenuRootForSwitcher(
  doc: Document,
  switcher: Element,
  preExisting?: Set<Element>,
): Element | null {
  const controlled = resolveControlledMenu(doc, switcher);
  if (controlled && hasMenuContent(getThinkingSearchRoot(controlled))) {
    return controlled;
  }

  const visible = collectVisibleMenus(doc);
  if (preExisting) {
    const newlyOpened = visible.filter(
      (el) => !preExisting.has(el) && hasMenuContent(getThinkingSearchRoot(el)),
    );
    if (newlyOpened.length > 0) {
      // Prefer innermost menu container (e.g., [role="menu"] over outer overlay) when available.
      const preferred = newlyOpened.find((el) => el.matches('[role="menu"], [role="listbox"], [data-test-id="bard-mode-menu"]'));
      return preferred ?? newlyOpened[0]!;
    }
  }

  // Fallback only to containers inside overlay/popover or with >= 2 visible menu items.
  const candidates = visible.filter((el) => {
    if (preExisting?.has(el)) {
      return false;
    }
    const root = getThinkingSearchRoot(el);
    if (!hasMenuContent(root)) {
      return false;
    }
    if (el.closest(".cdk-overlay-pane, gem-popover, [popover]")) {
      return true;
    }
    const items = queryAllFirstMatch(root, SELECTOR_GROUPS.modelMenuItem).elements.filter(isVisible);
    return items.length >= 2;
  });

  if (candidates.length > 0) {
    const preferred = candidates.find((el) => el.matches('[role="menu"], [role="listbox"], [data-test-id="bard-mode-menu"]'));
    return preferred ?? candidates[0]!;
  }
  return null;
}

function findOpenMenuRoot(doc: Document): Element | null {
  const switcher = queryFirst(doc, SELECTOR_GROUPS.modelSwitcherButton, true)?.element;
  if (switcher && switcher.getAttribute("aria-expanded") === "true") {
    const controlled = resolveControlledMenu(doc, switcher);
    if (controlled && hasMenuContent(getThinkingSearchRoot(controlled))) {
      return controlled;
    }
  }
  const visible = collectVisibleMenus(doc);
  for (const el of visible) {
    if (
      el.closest(".cdk-overlay-pane, gem-popover, [popover]") &&
      hasMenuContent(getThinkingSearchRoot(el))
    ) {
      return el;
    }
  }
  return null;
}

function findThinkingSubmenuTrigger(menuRoot: Element): Element | null {
  const candidates = menuRoot.querySelectorAll(
    'gem-menu-item, button, [role="menuitem"], [role="menuitemradio"], [aria-haspopup="true"], [aria-haspopup="menu"], [tabindex="0"]',
  );
  for (const el of candidates) {
    if (!isVisible(el)) {
      continue;
    }
    if (
      el.matches('[data-test-id^="bard-mode-option"], button[data-test-id="bard-mode-menu-button"]') ||
      el.closest('[data-test-id^="bard-mode-option"]')
    ) {
      continue;
    }
    const text = `${el.getAttribute("aria-label") ?? ""} ${extractCleanText(el)}`.trim();
    if (/thinking|reasoning|effort/i.test(text)) {
      return el;
    }
  }
  return null;
}

async function resolveThinkingItemsInMenu(
  doc: Document,
  menuRoot: Element,
  options: ModelActionOptions = {},
): Promise<ParsedThinkingItem[]> {
  const inline = findThinkingLevelItems(menuRoot);
  if (inline.length > 0) {
    return inline;
  }

  const trigger = findThinkingSubmenuTrigger(menuRoot);
  if (!trigger) {
    return [];
  }

  const timeoutMs = Math.min(1_500, options.timeoutMs ?? 4_000);
  const pollMs = options.pollMs ?? 50;
  const preMenus = new Set(collectVisibleMenus(doc));

  const view = doc.defaultView;
  trigger.dispatchEvent(new (view?.MouseEvent ?? MouseEvent)("mouseenter", { bubbles: true }));
  clickElement(trigger, doc);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const controlled = resolveControlledMenu(doc, trigger);
    if (controlled) {
      const fromControlled = findThinkingLevelItems(getThinkingSearchRoot(controlled));
      if (fromControlled.length > 0) {
        return fromControlled;
      }
    }

    for (const candidate of collectVisibleMenus(doc)) {
      if (preMenus.has(candidate)) {
        continue;
      }
      const fromNew = findThinkingLevelItems(getThinkingSearchRoot(candidate));
      if (fromNew.length > 0) {
        return fromNew;
      }
    }

    const fromSelf = findThinkingLevelItems(menuRoot);
    if (fromSelf.length > 0) {
      return fromSelf;
    }

    await sleep(pollMs);
  }

  return [];
}

async function waitForModelSwitcher(doc: Document, options: ModelActionOptions = {}): Promise<Element> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const match = queryFirst(doc, SELECTOR_GROUPS.modelSwitcherButton, true);
    if (match) {
      return match.element;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await sleep(pollMs);
  }

  throw new BridgeError(
    "SELECTOR_BROKEN",
    "Could not locate the Gemini model switcher button on the page.",
    { details: { selectorKey: "modelSwitcherButton" } },
  );
}

async function openModelMenu(
  doc: Document,
  options: ModelActionOptions = {},
): Promise<{
  switcher: Element;
  menuRoot: Element;
  items: ParsedModelItem[];
  thinkingItems: ParsedThinkingItem[];
  currentModel: string | null;
}> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 50;

  const switcher = await waitForModelSwitcher(doc, { timeoutMs, pollMs });
  const currentModel = readCurrentModelLabel(doc);

  let preExisting: Set<Element> | undefined;
  let menuRoot: Element | null = null;

  if (switcher.getAttribute("aria-expanded") === "true") {
    menuRoot = findMenuRootForSwitcher(doc, switcher);
  }

  if (!menuRoot) {
    preExisting = new Set(collectVisibleMenus(doc));
    clickElement(switcher, doc);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    menuRoot = findMenuRootForSwitcher(doc, switcher, preExisting);
    if (menuRoot) {
      const searchRoot = getThinkingSearchRoot(menuRoot);
      const thinkingItems = findThinkingLevelItems(searchRoot);
      const thinkingEls = new Set(thinkingItems.map((item) => item.element));
      const itemMatches = queryAllFirstMatch(searchRoot, SELECTOR_GROUPS.modelMenuItem).elements.filter(
        (el) => isVisible(el) && !thinkingEls.has(el),
      );
      const parsed = itemMatches
        .filter((el) => !thinkingItems.some((t) => el.isSameNode(t.element)))
        .map((el) => parseMenuItem(el, currentModel))
        .filter((item): item is ParsedModelItem => item !== null)
        // Skip rows that are strictly standalone thinking-level buttons.
        .filter((item) => !(thinkingItems.length > 0 && /^(?:low|medium|high)$/i.test(item.option.name)));

      if (parsed.length > 0 || thinkingItems.length > 0) {
        // Guard against multiple false-positive selected markers when currentModel uniquely identifies one item.
        if (currentModel) {
          const exactMatches = parsed.filter((item) =>
            matchesModelSwitcherLabel(currentModel, item.option.name),
          );
          const selectedCount = parsed.filter((item) => item.option.selected).length;
          if (exactMatches.length === 1 && selectedCount > 1) {
            for (const item of parsed) {
              item.option.selected = matchesModelSwitcherLabel(currentModel, item.option.name);
            }
          }
        }
        return { switcher, menuRoot: searchRoot, items: parsed, thinkingItems, currentModel };
      }
    }
    await sleep(pollMs);
  }

  throw new BridgeError(
    "SELECTOR_BROKEN",
    "Opened the model switcher, but no model menu options appeared.",
    { details: { selectorKey: "modelMenuItem" } },
  );
}

function findBestModelMatch(items: ParsedModelItem[], query: string): ParsedModelItem | null {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return null;
  }

  const exact = items.find((item) => item.option.name.toLowerCase() === needle);
  if (exact) {
    return exact;
  }

  const prefix = items.find((item) => item.option.name.toLowerCase().startsWith(needle));
  if (prefix) {
    return prefix;
  }

  const containsName = items.find((item) => item.option.name.toLowerCase().includes(needle));
  if (containsName) {
    return containsName;
  }

  const containsFull = items.find((item) =>
    `${item.option.name} ${item.option.description}`.toLowerCase().includes(needle),
  );
  return containsFull ?? null;
}

function applySliderValue(slider: Element, value: string): void {
  const view = slider.ownerDocument?.defaultView;
  if (view && slider instanceof view.HTMLInputElement) {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      view.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (nativeSetter) {
      nativeSetter.call(slider, value);
    } else {
      slider.value = value;
    }
    slider.dispatchEvent(new view.Event("input", { bubbles: true }));
    slider.dispatchEvent(new view.Event("change", { bubbles: true }));
  } else {
    slider.setAttribute("aria-valuenow", value);
    slider.dispatchEvent(new (view?.Event ?? Event)("change", { bubbles: true }));
  }
}

export async function listAvailableModels(
  doc: Document,
  options: ModelActionOptions = {},
): Promise<ModelsResult> {
  const { switcher, menuRoot, items, thinkingItems: initialThinking, currentModel } =
    await openModelMenu(doc, options);
  const thinkingItems =
    initialThinking.length > 0
      ? initialThinking
      : await resolveThinkingItemsInMenu(doc, menuRoot, options);
  closeMenu(doc, switcher);
  const selectedFromList = items.find((item) => item.option.selected)?.option.name ?? null;
  const currentThinkingLevel =
    thinkingItems.find((item) => item.option.selected)?.option.level ?? null;

  const result: ModelsResult = {
    currentModel: currentModel ?? selectedFromList,
    models: items.map((item) => item.option),
  };
  if (thinkingItems.length > 0) {
    result.currentThinkingLevel = currentThinkingLevel;
    result.thinkingLevels = thinkingItems.map((item) => item.option);
  }
  return result;
}

export async function configureModelAndThinking(
  doc: Document,
  request: { model?: string; thinkingLevel?: ThinkingLevel },
  options: ModelActionOptions = {},
): Promise<ModelAndThinkingResult> {
  const requestedModel = request.model?.trim();
  const requestedThinking = request.thinkingLevel;

  let resolvedModel = readCurrentModelLabel(doc);
  let resolvedThinking: ThinkingLevel | null = null;

  if (!requestedModel && !requestedThinking) {
    return { model: resolvedModel, thinkingLevel: null };
  }

  // Fast-path when only model is requested and it already matches the switcher label (including compound labels like "Neon High").
  if (
    requestedModel &&
    !requestedThinking &&
    matchesModelSwitcherLabel(resolvedModel, requestedModel)
  ) {
    return { model: resolvedModel, thinkingLevel: null };
  }

  const pollWait = Math.min(250, options.pollMs ? options.pollMs * 2 : 250);

  let state = await openModelMenu(doc, options);

  if (requestedModel) {
    const matched = findBestModelMatch(state.items, requestedModel);
    const available = state.items.map((item) => item.option.name);
    if (!matched) {
      closeMenu(doc, state.switcher);
      throw new BridgeError(
        "MODEL_NOT_FOUND",
        `Model "${requestedModel}" was not found. Available models: ${available.join(", ")}.`,
        { details: { requested: requestedModel, available } },
      );
    }
    if (matched.option.disabled) {
      closeMenu(doc, state.switcher);
      throw new BridgeError(
        "MODEL_NOT_FOUND",
        `Model "${matched.option.name}" is currently disabled or unavailable in this account.`,
        { details: { requested: requestedModel, disabled: true, available } },
      );
    }

    // Skip clicking when the switcher button already reflects the matched model (e.g. "Neon" or "Neon High").
    const previousLabel = readCurrentModelLabel(doc);
    const alreadySelected = matchesModelSwitcherLabel(state.currentModel, matched.option.name);
    if (!alreadySelected) {
      clickElement(matched.element, doc);
      const switchDeadline = Date.now() + Math.min(1_500, options.timeoutMs ?? 4_000);
      const switchPollMs = options.pollMs ?? 50;
      while (Date.now() < switchDeadline) {
        await sleep(switchPollMs);
        const nowLabel = readCurrentModelLabel(doc);
        if (
          nowLabel &&
          (matchesModelSwitcherLabel(nowLabel, matched.option.name) ||
            (previousLabel !== null && nowLabel !== previousLabel))
        ) {
          break;
        }
      }
      await sleep(Math.min(100, pollWait));
    }
    resolvedModel = readCurrentModelLabel(doc) ?? matched.option.name;
  }

  if (requestedThinking) {
    // Re-open the dropdown if selecting the model dismissed it.
    const stillOpen =
      state.switcher.getAttribute("aria-expanded") === "true"
        ? (findMenuRootForSwitcher(doc, state.switcher) ?? findOpenMenuRoot(doc))
        : findOpenMenuRoot(doc);
    if (!stillOpen) {
      state = await openModelMenu(doc, options);
    } else {
      const root = getThinkingSearchRoot(stillOpen);
      state = {
        ...state,
        menuRoot: root,
        thinkingItems: findThinkingLevelItems(root),
      };
    }

    if (state.thinkingItems.length === 0) {
      const resolvedThinkingItems = await resolveThinkingItemsInMenu(doc, state.menuRoot, options);
      state = {
        ...state,
        thinkingItems: resolvedThinkingItems,
      };
    }

    if (state.thinkingItems.length === 0) {
      // Leave menu open briefly for diagnostic capture inside content.ts; caller closes it with Escape.
      throw new BridgeError(
        "SELECTOR_BROKEN",
        "Could not locate thinking level options (low/medium/high) inside the model dropdown menu.",
        { details: { selectorKey: "thinkingLevelOption", requestedThinking } },
      );
    }

    const target = state.thinkingItems.find((item) => item.option.level === requestedThinking);
    if (!target) {
      const availableLevels = state.thinkingItems.map((item) => item.option.level);
      closeMenu(doc, state.switcher);
      throw new BridgeError(
        "INVALID_REQUEST",
        `Thinking level "${requestedThinking}" is not available. Available levels: ${availableLevels.join(", ")}.`,
        { details: { requestedThinking, availableLevels } },
      );
    }
    if (target.option.disabled) {
      closeMenu(doc, state.switcher);
      throw new BridgeError(
        "INVALID_REQUEST",
        `Thinking level "${requestedThinking}" is currently disabled for the selected model.`,
        { details: { requestedThinking, disabled: true } },
      );
    }

    if (!target.option.selected) {
      if (target.kind === "slider" && target.sliderValue !== undefined) {
        applySliderValue(target.element, target.sliderValue);
      } else {
        clickElement(target.element, doc);
      }
      await sleep(pollWait);
    }
    resolvedThinking = requestedThinking;
    resolvedModel = readCurrentModelLabel(doc) ?? resolvedModel;
  }

  if (state.switcher.getAttribute("aria-expanded") === "true" || findOpenMenuRoot(doc)) {
    closeMenu(doc, state.switcher);
  }

  return { model: resolvedModel, thinkingLevel: resolvedThinking };
}

export async function selectModel(
  doc: Document,
  requestedModel: string,
  options: ModelActionOptions = {},
): Promise<string> {
  const result = await configureModelAndThinking(doc, { model: requestedModel }, options);
  return result.model ?? requestedModel;
}

export async function selectThinkingLevel(
  doc: Document,
  level: ThinkingLevel,
  options: ModelActionOptions = {},
): Promise<ThinkingLevel> {
  const result = await configureModelAndThinking(doc, { thinkingLevel: level }, options);
  return result.thinkingLevel ?? level;
}
