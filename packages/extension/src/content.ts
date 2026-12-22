import {
  BridgeError,
  markdownToPlainText,
} from "@gemini-web-bridge/shared";
import type {
  DiagnosticSnapshot,
  ExtensionPromptPayload,
  ExtensionPromptResultPayload,
  ModelsResult,
  SerializedBridgeError,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
import { waitForGenerationComplete } from "./completion.js";
import { extractMarkdownFromElement } from "./markdown.js";
import {
  configureModelAndThinking,
  listAvailableModels,
  readCurrentModelLabel,
} from "./models.js";
import {
  REQUIRED_UI_CHECK_KEYS,
  SELECTORS_VERSION,
  SELECTOR_GROUPS,
  captureDiagnosticSnapshot,
  checkSelectors,
  detectAuthRequired,
  detectChallengeRequired,
  detectRateLimited,
  getResponseTurns,
  isButtonDisabled,
  parseConversationIdFromUrl,
  queryFirst,
} from "./selectors.js";

interface ContentPingMessage {
  type: "PING_CONTENT";
}

interface ContentCheckUiMessage {
  type: "CHECK_UI";
  inspectMenu?: boolean;
}

interface ContentPrepareNewChatMessage {
  type: "PREPARE_NEW_CHAT";
}

interface ContentExecutePromptMessage {
  type: "EXECUTE_PROMPT";
  payload: ExtensionPromptPayload;
}

interface ContentCancelPromptMessage {
  type: "CANCEL_PROMPT";
  requestId: string;
}

interface ContentListModelsMessage {
  type: "LIST_MODELS";
}

type ContentRequestMessage =
  | ContentPingMessage
  | ContentCheckUiMessage
  | ContentPrepareNewChatMessage
  | ContentExecutePromptMessage
  | ContentCancelPromptMessage
  | ContentListModelsMessage;

type ContentResponse =
  | { ok: true; pong: true; url: string }
  | { ok: true; uiCheck: UiCheckResult }
  | { ok: true; prepared: boolean }
  | { ok: true; models: ModelsResult }
  | { ok: true; result: ExtensionPromptResultPayload }
  | { ok: true; cancelled: boolean }
  | { ok: false; error: SerializedBridgeError; diagnostic?: DiagnosticSnapshot };

declare global {
  interface Window {
    __geminiWebBridgeLoaded?: boolean;
  }
}

const activeControllers = new Map<string, AbortController>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toSerializedError(
  err: unknown,
  requestId: string,
  reason: string,
  includeDiagnostic: boolean,
): { error: SerializedBridgeError; diagnostic?: DiagnosticSnapshot } {
  if (err instanceof BridgeError) {
    const serialized = err.toJSON();
    serialized.requestId = requestId;
    const diagnostic =
      includeDiagnostic ||
      err.code === "SELECTOR_BROKEN" ||
      err.code === "FIRST_TOKEN_TIMEOUT" ||
      err.code === "GENERATION_TIMEOUT"
        ? captureDiagnosticSnapshot(document, window.location.href, reason)
        : undefined;
    return diagnostic ? { error: serialized, diagnostic } : { error: serialized };
  }

  const message = err instanceof Error ? err.message : String(err);
  const bridgeErr = new BridgeError("INTERNAL_ERROR", message, { requestId });
  return {
    error: bridgeErr.toJSON(),
    diagnostic: captureDiagnosticSnapshot(document, window.location.href, reason),
  };
}

function setComposerText(composer: Element, prompt: string): void {
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    composer.focus();
    const proto =
      composer instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(composer, prompt);
    } else {
      composer.value = prompt;
    }
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
    composer.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }

  const el = composer as HTMLElement;
  el.focus();

  // Select existing draft content so execCommand/DOM replacement clears it cleanly.
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  let inserted = false;
  try {
    // Deprecated but still the most reliable path for Quill/Angular contenteditable editors.
    inserted = document.execCommand("insertText", false, prompt);
  } catch {
    inserted = false;
  }

  if (!inserted || !(el.textContent ?? "").includes(prompt.slice(0, Math.min(24, prompt.length)))) {
    el.innerHTML = "";
    const lines = prompt.replace(/\r\n/g, "\n").split("\n");
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const p = document.createElement("p");
      if (line.length === 0) {
        p.appendChild(document.createElement("br"));
      } else {
        p.textContent = line;
      }
      fragment.appendChild(p);
    }
    el.appendChild(fragment);
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      }),
    );
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

async function waitForComposer(timeoutMs: number, signal: AbortSignal): Promise<Element> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) {
      throw new BridgeError("GENERATION_ABORTED", "Prompt cancelled before submission.");
    }
    const url = window.location.href;
    if (detectChallengeRequired(document, url)) {
      throw new BridgeError(
        "CHALLENGE_REQUIRED",
        "Google requested human verification or a CAPTCHA challenge.",
      );
    }
    if (detectAuthRequired(document, url)) {
      throw new BridgeError(
        "AUTH_REQUIRED",
        "Gemini session is signed out or redirected to Google Sign-In.",
      );
    }
    const match = queryFirst(document, SELECTOR_GROUPS.composer, true);
    if (match) {
      return match.element;
    }
    await sleep(150);
  }

  throw new BridgeError(
    "SELECTOR_BROKEN",
    "Could not locate the Gemini prompt composer input on the page.",
    { details: { selectorKey: "composer", url: window.location.href } },
  );
}

async function submitPrompt(
  composer: Element,
  prompt: string,
  initialTurnCount: number,
  signal: AbortSignal,
): Promise<void> {
  setComposerText(composer, prompt);

  // Give Angular/Quill a brief window to enable the send button.
  const enableDeadline = Date.now() + 4_000;
  let sendBtn: Element | null = null;
  while (Date.now() < enableDeadline) {
    if (signal.aborted) {
      throw new BridgeError("GENERATION_ABORTED", "Prompt cancelled before sending.");
    }
    const match = queryFirst(document, SELECTOR_GROUPS.sendButton, true);
    if (match && !isButtonDisabled(match.element)) {
      sendBtn = match.element;
      break;
    }
    await sleep(100);
  }

  if (sendBtn instanceof HTMLElement) {
    sendBtn.click();
  } else {
    // Fallback: dispatch Enter on the composer if the send button stayed hidden or changed selector.
    composer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
    composer.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
      }),
    );
  }

  // Verify briefly whether submission actually began; if composer text is untouched and send button didn't exist, surface SELECTOR_BROKEN.
  const verifyDeadline = Date.now() + 1_500;
  while (Date.now() < verifyDeadline) {
    if (signal.aborted) {
      throw new BridgeError("GENERATION_ABORTED", "Prompt cancelled right after sending.");
    }
    if (
      queryFirst(document, SELECTOR_GROUPS.stopButton, true) !== null ||
      getResponseTurns(document).elements.length > initialTurnCount
    ) {
      return;
    }
    const remainingText =
      composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
        ? composer.value.trim()
        : (composer.textContent ?? "").trim();
    if (remainingText.length === 0) {
      return;
    }
    await sleep(100);
  }

  if (!sendBtn) {
    throw new BridgeError(
      "SELECTOR_BROKEN",
      "Could not find an enabled Send button and Enter fallback did not submit the prompt.",
      { details: { selectorKey: "sendButton", url: window.location.href } },
    );
  }
}

async function prepareNewChatSpa(): Promise<boolean> {
  const url = window.location.href;
  if (detectChallengeRequired(document, url)) {
    throw new BridgeError(
      "CHALLENGE_REQUIRED",
      "Google requested human verification or a CAPTCHA challenge.",
    );
  }
  if (detectAuthRequired(document, url)) {
    throw new BridgeError(
      "AUTH_REQUIRED",
      "Gemini session is signed out or redirected to Google Sign-In.",
    );
  }

  const isCleanNewChat = () =>
    parseConversationIdFromUrl(window.location.href) === null &&
    getResponseTurns(document).elements.length === 0 &&
    queryFirst(document, SELECTOR_GROUPS.composer, true) !== null;

  if (isCleanNewChat()) {
    return true;
  }

  const newChatBtn = queryFirst(document, SELECTOR_GROUPS.newChatButton, true);
  if (!newChatBtn || !(newChatBtn.element instanceof HTMLElement)) {
    return false;
  }

  newChatBtn.element.click();
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (isCleanNewChat()) {
      return true;
    }
    await sleep(100);
  }
  return false;
}

async function runUiCheck(inspectMenu = false): Promise<UiCheckResult> {
  const url = window.location.href;
  const authRequired = detectAuthRequired(document, url);
  const challengeRequired = detectChallengeRequired(document, url);
  const rateLimited = detectRateLimited(document);

  let diagnostic: DiagnosticSnapshot | undefined;
  let openedForInspection = false;

  if (inspectMenu && !authRequired && !challengeRequired) {
    const switcher = queryFirst(document, SELECTOR_GROUPS.modelSwitcherButton, true);
    if (switcher && switcher.element instanceof HTMLElement) {
      const preMenus = new Set<Element>(
        Array.from(document.querySelectorAll('.cdk-overlay-pane, gem-popover, [role="menu"], [role="listbox"]'))
          .filter((el) => el.children.length > 0),
      );
      switcher.element.click();
      openedForInspection = true;
      const deadline = Date.now() + 2_500;
      while (Date.now() < deadline) {
        const controlledIds = `${switcher.element.getAttribute("aria-controls") ?? ""} ${switcher.element.getAttribute("aria-owns") ?? ""}`
          .split(/\s+/)
          .filter(Boolean);
        const hasControlled = controlledIds.some((id) => {
          const el = document.getElementById(id);
          return el !== null && el.children.length > 0;
        });
        const hasNewMenu = Array.from(
          document.querySelectorAll('.cdk-overlay-pane, gem-popover, [role="menu"], [role="listbox"]'),
        ).some((el) => el.children.length > 0 && !preMenus.has(el));
        if (hasControlled || hasNewMenu) {
          await sleep(150);
          break;
        }
        await sleep(100);
      }
    }
  }

  const selectors = checkSelectors(document);
  const composerMatched = selectors.find((s) => s.key === "composer")?.matched ?? false;
  const missingRequired = selectors
    .filter((s) => REQUIRED_UI_CHECK_KEYS.includes(s.key as (typeof REQUIRED_UI_CHECK_KEYS)[number]))
    .filter((s) => !s.matched)
    .map((s) => s.key);

  const ok = !authRequired && !challengeRequired && !rateLimited && composerMatched;

  if (inspectMenu || (missingRequired.length > 0 && !ok)) {
    diagnostic = captureDiagnosticSnapshot(
      document,
      url,
      inspectMenu
        ? "ui-check-menu-inspection"
        : `ui-check failed (missing: ${missingRequired.join(", ")})`,
    );
  }

  if (openedForInspection) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const backdrop = document.querySelector(".cdk-overlay-backdrop");
    if (backdrop instanceof HTMLElement) {
      backdrop.click();
    }
  }

  return {
    ok,
    url,
    conversationId: parseConversationIdFromUrl(url),
    authRequired,
    challengeRequired,
    rateLimited,
    selectors,
    selectorsVersion: SELECTORS_VERSION,
    ...(diagnostic ? { diagnostic } : {}),
  };
}

async function handleExecutePrompt(payload: ExtensionPromptPayload): Promise<ContentResponse> {
  const controller = new AbortController();
  activeControllers.set(payload.requestId, controller);

  try {
    const url = window.location.href;
    if (detectChallengeRequired(document, url)) {
      throw new BridgeError(
        "CHALLENGE_REQUIRED",
        "Google requested human verification or a CAPTCHA challenge.",
      );
    }
    if (detectAuthRequired(document, url)) {
      throw new BridgeError(
        "AUTH_REQUIRED",
        "Gemini session is signed out or redirected to Google Sign-In.",
      );
    }

    const composer = await waitForComposer(Math.min(15_000, payload.firstTokenTimeoutMs), controller.signal);

    // Ensure no previous generation is still streaming on this tab.
    if (queryFirst(document, SELECTOR_GROUPS.stopButton, true) !== null) {
      throw new BridgeError(
        "INVALID_REQUEST",
        "Gemini is already generating a response in this tab. Wait for it to finish and retry.",
      );
    }

    let selectedModel: string | null = null;
    let selectedThinkingLevel = payload.thinkingLevel ?? null;
    if (payload.model || payload.thinkingLevel) {
      try {
        const configured = await configureModelAndThinking(document, {
          model: payload.model,
          thinkingLevel: payload.thinkingLevel,
        });
        selectedModel = configured.model;
        selectedThinkingLevel = configured.thinkingLevel;
      } catch (err) {
        // Capture diagnostic while any dropdown overlay is still open before closing it.
        const serialized = toSerializedError(
          err,
          payload.requestId,
          "configure-model-thinking-error",
          err instanceof BridgeError && err.code === "SELECTOR_BROKEN",
        );
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return { ok: false, ...serialized };
      }
    } else {
      selectedModel = readCurrentModelLabel(document);
    }

    const initialTurnCount = getResponseTurns(document).elements.length;

    await submitPrompt(composer, payload.prompt, initialTurnCount, controller.signal);

    let lastSentMarkdown = "";
    const onProgress = payload.stream
      ? (contentEl: Element) => {
          const partial = extractMarkdownFromElement(contentEl);
          if (!partial.markdown || partial.markdown === lastSentMarkdown) {
            return;
          }
          const delta = partial.markdown.startsWith(lastSentMarkdown)
            ? partial.markdown.slice(lastSentMarkdown.length)
            : "";
          lastSentMarkdown = partial.markdown;
          void chrome.runtime
            .sendMessage({
              type: "PROMPT_CHUNK",
              requestId: payload.requestId,
              delta,
              markdown: partial.markdown,
              text: markdownToPlainText(partial.markdown),
            })
            .catch(() => {
              // Ignore transient chunk delivery errors; final result is still returned.
            });
        }
      : undefined;

    const completion = await waitForGenerationComplete({
      doc: document,
      getUrl: () => window.location.href,
      initialTurnCount,
      firstTokenTimeoutMs: payload.firstTokenTimeoutMs,
      totalTimeoutMs: payload.totalTimeoutMs,
      settleMs: payload.settleMs,
      signal: controller.signal,
      onProgress,
    });

    const extracted = extractMarkdownFromElement(completion.contentElement);
    const markdown = extracted.markdown;
    const text = markdownToPlainText(markdown);

    const result: ExtensionPromptResultPayload = {
      requestId: payload.requestId,
      markdown,
      text,
      codeBlocks: extracted.codeBlocks,
      conversationId: parseConversationIdFromUrl(window.location.href),
      mode: payload.mode,
      model: selectedModel ?? readCurrentModelLabel(document),
      thinkingLevel: selectedThinkingLevel,
      timing: {
        firstTokenMs: completion.firstTokenMs,
        generationMs: completion.generationMs,
      },
    };

    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      ...toSerializedError(err, payload.requestId, "execute-prompt-error", false),
    };
  } finally {
    activeControllers.delete(payload.requestId);
  }
}

if (!window.__geminiWebBridgeLoaded) {
  window.__geminiWebBridgeLoaded = true;

  chrome.runtime.onMessage.addListener(
    (message: ContentRequestMessage, _sender, sendResponse: (response: ContentResponse) => void) => {
      if (!message || typeof message !== "object") {
        return false;
      }

      if (message.type === "PING_CONTENT") {
        sendResponse({ ok: true, pong: true, url: window.location.href });
        return false;
      }

      if (message.type === "CHECK_UI") {
        void runUiCheck(Boolean(message.inspectMenu))
          .then((uiCheck) => sendResponse({ ok: true, uiCheck }))
          .catch((err) => {
            sendResponse({
              ok: false,
              ...toSerializedError(err, "check-ui", "check-ui-exception", true),
            });
          });
        return true;
      }

      if (message.type === "PREPARE_NEW_CHAT") {
        void prepareNewChatSpa()
          .then((prepared) => sendResponse({ ok: true, prepared }))
          .catch((err) => {
            sendResponse({
              ok: false,
              ...toSerializedError(err, "prepare-new-chat", "prepare-new-chat-error", false),
            });
          });
        return true;
      }

      if (message.type === "CANCEL_PROMPT") {
        const controller = activeControllers.get(message.requestId);
        if (controller) {
          controller.abort();
          sendResponse({ ok: true, cancelled: true });
        } else {
          sendResponse({ ok: true, cancelled: false });
        }
        return false;
      }

      if (message.type === "EXECUTE_PROMPT") {
        void handleExecutePrompt(message.payload).then(sendResponse);
        return true;
      }

      if (message.type === "LIST_MODELS") {
        void (async () => {
          try {
            const url = window.location.href;
            if (detectChallengeRequired(document, url)) {
              throw new BridgeError(
                "CHALLENGE_REQUIRED",
                "Google requested human verification or a CAPTCHA challenge.",
              );
            }
            if (detectAuthRequired(document, url)) {
              throw new BridgeError(
                "AUTH_REQUIRED",
                "Gemini session is signed out or redirected to Google Sign-In.",
              );
            }
            const models = await listAvailableModels(document);
            sendResponse({ ok: true, models });
          } catch (err) {
            sendResponse({
              ok: false,
              ...toSerializedError(err, "list-models", "list-models-error", true),
            });
          }
        })();
        return true;
      }

      return false;
    },
  );
}
