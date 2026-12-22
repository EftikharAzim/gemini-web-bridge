import { BridgeError } from "@gemini-web-bridge/shared";
import {
  SELECTOR_GROUPS,
  detectAuthRequired,
  detectChallengeRequired,
  detectRateLimited,
  getResponseContentElement,
  getResponseTurns,
  queryFirst,
} from "./selectors.js";

export type CompletionPhase = "WAITING_FOR_TURN" | "STREAMING" | "SETTLING" | "COMPLETE";

export interface WaitForCompletionOptions {
  doc: Document;
  getUrl: () => string;
  initialTurnCount: number;
  firstTokenTimeoutMs: number;
  totalTimeoutMs: number;
  settleMs: number;
  pollIntervalMs?: number;
  fallbackSettleMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  onPhaseChange?: (phase: CompletionPhase) => void;
  onProgress?: (contentElement: Element, phase: CompletionPhase) => void;
  progressThrottleMs?: number;
}

export interface WaitForCompletionResult {
  turnElement: Element;
  contentElement: Element;
  firstTokenMs: number;
  generationMs: number;
}

export function waitForGenerationComplete(
  options: WaitForCompletionOptions,
): Promise<WaitForCompletionResult> {
  const {
    doc,
    getUrl,
    initialTurnCount,
    firstTokenTimeoutMs,
    totalTimeoutMs,
    settleMs,
    pollIntervalMs = 250,
    fallbackSettleMs = Math.max(settleMs * 4, 3_000),
    signal,
    onPhaseChange,
    onProgress,
    progressThrottleMs = 120,
  } = options;
  const now = options.now ?? (() => Date.now());

  return new Promise<WaitForCompletionResult>((resolve, reject) => {
    const startedAt = now();
    let settled = false;
    let phase: CompletionPhase = "WAITING_FOR_TURN";
    let firstTokenMs: number | null = null;
    let sawGenerating = false;
    let lastText = "";
    let lastChangeAt = startedAt;
    let lastProgressAt = 0;
    let observer: MutationObserver | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const setPhase = (next: CompletionPhase) => {
      if (next !== phase) {
        phase = next;
        onPhaseChange?.(next);
      }
    };

    const cleanup = () => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: BridgeError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (result: WaitForCompletionResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const clickStopIfVisible = () => {
      const stopMatch = queryFirst(doc, SELECTOR_GROUPS.stopButton, true);
      const view = doc.defaultView;
      if (stopMatch && view && stopMatch.element instanceof view.HTMLElement) {
        stopMatch.element.click();
      }
    };

    const onAbort = () => {
      try {
        clickStopIfVisible();
      } catch {
        // Ignore click failures during abort cleanup.
      }
      fail(new BridgeError("GENERATION_ABORTED", "Generation was cancelled by the caller."));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const inspect = () => {
      if (settled) {
        return;
      }

      const elapsed = now() - startedAt;
      const url = getUrl();

      if (detectChallengeRequired(doc, url)) {
        fail(
          new BridgeError(
            "CHALLENGE_REQUIRED",
            "Google requested human verification or a CAPTCHA challenge.",
          ),
        );
        return;
      }

      if (detectAuthRequired(doc, url)) {
        fail(
          new BridgeError(
            "AUTH_REQUIRED",
            "Gemini session is signed out or redirected to Google Sign-In.",
          ),
        );
        return;
      }

      const rateLimitText = detectRateLimited(doc);
      if (rateLimitText) {
        fail(
          new BridgeError(
            "RATE_LIMITED",
            `Gemini displayed a rate or quota limit banner: ${rateLimitText}`,
          ),
        );
        return;
      }

      const stopVisible = queryFirst(doc, SELECTOR_GROUPS.stopButton, true) !== null;
      const turns = getResponseTurns(doc).elements;
      const hasNewTurn = turns.length > initialTurnCount;
      const latestTurn = hasNewTurn ? turns[turns.length - 1]! : null;
      // Scope streamingIndicator strictly to the active response turn so unrelated page spinners never stall completion.
      const streamingVisible =
        latestTurn !== null &&
        (latestTurn.getAttribute("aria-busy") === "true" ||
          queryFirst(latestTurn, SELECTOR_GROUPS.streamingIndicator, true) !== null);
      const isGenerating = stopVisible || streamingVisible;
      if (isGenerating) {
        sawGenerating = true;
      }

      if (!hasNewTurn || !latestTurn) {
        if (elapsed >= firstTokenTimeoutMs) {
          fail(
            new BridgeError(
              "FIRST_TOKEN_TIMEOUT",
              `No response turn appeared within ${firstTokenTimeoutMs}ms.`,
              { details: { elapsedMs: elapsed, initialTurnCount, currentTurnCount: turns.length } },
            ),
          );
        }
        return;
      }

      const contentMatch = getResponseContentElement(latestTurn);
      const contentEl = contentMatch ? contentMatch.element : latestTurn;
      const currentText = (contentEl.textContent ?? "").trim();
      const nonEmpty = currentText.length > 0;

      if (firstTokenMs === null && (nonEmpty || isGenerating)) {
        firstTokenMs = elapsed;
        setPhase("STREAMING");
      }

      if (firstTokenMs === null) {
        if (elapsed >= firstTokenTimeoutMs) {
          fail(
            new BridgeError(
              "FIRST_TOKEN_TIMEOUT",
              `Response turn appeared but stayed empty for ${firstTokenTimeoutMs}ms.`,
              { details: { elapsedMs: elapsed } },
            ),
          );
        }
        return;
      }

      const textChanged = currentText !== lastText;
      if (textChanged) {
        lastText = currentText;
        lastChangeAt = now();
      }

      if (nonEmpty && textChanged && onProgress) {
        const currentTime = now();
        if (currentTime - lastProgressAt >= progressThrottleMs) {
          lastProgressAt = currentTime;
          onProgress(contentEl, phase);
        }
      }

      if (elapsed >= totalTimeoutMs) {
        fail(
          new BridgeError(
            "GENERATION_TIMEOUT",
            `Gemini did not finish generating within ${totalTimeoutMs}ms.`,
            {
              details: {
                elapsedMs: elapsed,
                firstTokenMs,
                partialMarkdown: currentText,
              },
            },
          ),
        );
        return;
      }

      if (isGenerating) {
        setPhase("STREAMING");
        return;
      }

      if (!nonEmpty) {
        return;
      }

      setPhase("SETTLING");
      const quietMs = now() - lastChangeAt;
      const hasActions =
        queryFirst(latestTurn, SELECTOR_GROUPS.responseCompletedActions, true) !== null ||
        queryFirst(latestTurn, SELECTOR_GROUPS.responseCompletedActions, false) !== null;

      if (hasActions && quietMs >= settleMs) {
        setPhase("COMPLETE");
        succeed({
          turnElement: latestTurn,
          contentElement: contentEl,
          firstTokenMs,
          generationMs: elapsed,
        });
        return;
      }

      // Fallback when Stop button was observed disappearing and output stabilized even if action-bar selectors drifted.
      if (sawGenerating && quietMs >= fallbackSettleMs) {
        setPhase("COMPLETE");
        succeed({
          turnElement: latestTurn,
          contentElement: contentEl,
          firstTokenMs,
          generationMs: elapsed,
        });
      }
    };

    const MutationObserverCtor = doc.defaultView?.MutationObserver;
    if (MutationObserverCtor && doc.documentElement) {
      observer = new MutationObserverCtor(() => {
        inspect();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "aria-hidden", "aria-label", "aria-busy", "disabled"],
      });
    }

    timer = setInterval(inspect, pollIntervalMs);
    inspect();
  });
}
