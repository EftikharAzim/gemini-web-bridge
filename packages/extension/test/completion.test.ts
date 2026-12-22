import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BridgeError } from "@gemini-web-bridge/shared";
import { JSDOM } from "jsdom";
import { waitForGenerationComplete } from "../src/completion.js";

function createGeminiDom(initialHtml = '<div contenteditable="true" role="textbox"></div>') {
  return new JSDOM(`<!doctype html><html><body><main>${initialHtml}</main></body></html>`, {
    url: "https://gemini.google.com/app/conv123",
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("waitForGenerationComplete", () => {
  it("waits for Stop button to disappear, actions to appear, and text to settle", async () => {
    const dom = createGeminiDom();
    const doc = dom.window.document;
    const main = doc.querySelector("main")!;

    const promise = waitForGenerationComplete({
      doc,
      getUrl: () => "https://gemini.google.com/app/conv123",
      initialTurnCount: 0,
      firstTokenTimeoutMs: 2_000,
      totalTimeoutMs: 4_000,
      settleMs: 120,
      pollIntervalMs: 30,
    });

    await delay(40);
    const turn = doc.createElement("model-response");
    turn.innerHTML = `<message-content><div class="markdown"><p>Thinking...</p></div></message-content>`;
    const stopBtn = doc.createElement("button");
    stopBtn.className = "stop-button";
    stopBtn.setAttribute("aria-label", "Stop response");
    main.appendChild(turn);
    main.appendChild(stopBtn);

    // Pause longer than settleMs while Stop button is still visible (reasoning pause).
    await delay(220);
    turn.querySelector(".markdown")!.innerHTML = `<p>Final answer</p>`;
    await delay(40);
    stopBtn.remove();
    const actions = doc.createElement("message-actions");
    actions.innerHTML = `<button aria-label="Copy response">Copy</button>`;
    turn.appendChild(actions);

    const result = await promise;
    assert.equal(result.contentElement.textContent?.trim(), "Final answer");
    assert.ok(result.firstTokenMs >= 0);
    assert.ok(result.generationMs >= 300);
  });

  it("uses fallback settle window when Stop disappears without action bar selectors", async () => {
    const dom = createGeminiDom();
    const doc = dom.window.document;
    const main = doc.querySelector("main")!;

    const promise = waitForGenerationComplete({
      doc,
      getUrl: () => "https://gemini.google.com/app/conv123",
      initialTurnCount: 0,
      firstTokenTimeoutMs: 2_000,
      totalTimeoutMs: 4_000,
      settleMs: 80,
      fallbackSettleMs: 200,
      pollIntervalMs: 25,
    });

    const turn = doc.createElement("model-response");
    turn.innerHTML = `<div class="markdown"><p>Done without actions</p></div>`;
    const stopBtn = doc.createElement("button");
    stopBtn.className = "stop-button";
    main.appendChild(turn);
    main.appendChild(stopBtn);

    await delay(40);
    stopBtn.remove();

    const result = await promise;
    assert.equal(result.contentElement.textContent?.trim(), "Done without actions");
  });

  it("throws FIRST_TOKEN_TIMEOUT when no new turn appears", async () => {
    const dom = createGeminiDom();
    await assert.rejects(
      waitForGenerationComplete({
        doc: dom.window.document,
        getUrl: () => "https://gemini.google.com/app",
        initialTurnCount: 0,
        firstTokenTimeoutMs: 120,
        totalTimeoutMs: 1_000,
        settleMs: 50,
        pollIntervalMs: 25,
      }),
      (err: unknown) => err instanceof BridgeError && err.code === "FIRST_TOKEN_TIMEOUT",
    );
  });

  it("throws GENERATION_TIMEOUT with partialMarkdown when streaming never finishes", async () => {
    const dom = createGeminiDom();
    const doc = dom.window.document;
    const main = doc.querySelector("main")!;

    const turn = doc.createElement("model-response");
    turn.innerHTML = `<div class="markdown"><p>Partial reply</p></div>`;
    const stopBtn = doc.createElement("button");
    stopBtn.className = "stop-button";
    main.appendChild(turn);
    main.appendChild(stopBtn);

    await assert.rejects(
      waitForGenerationComplete({
        doc,
        getUrl: () => "https://gemini.google.com/app",
        initialTurnCount: 0,
        firstTokenTimeoutMs: 500,
        totalTimeoutMs: 180,
        settleMs: 50,
        pollIntervalMs: 25,
      }),
      (err: unknown) =>
        err instanceof BridgeError &&
        err.code === "GENERATION_TIMEOUT" &&
        err.details?.partialMarkdown === "Partial reply",
    );
  });

  it("fails immediately on rate limit and challenge signals", async () => {
    const domRate = createGeminiDom(
      `<div contenteditable="true" role="textbox"></div><div role="alert">You've reached your limit. Try again later.</div>`,
    );
    await assert.rejects(
      waitForGenerationComplete({
        doc: domRate.window.document,
        getUrl: () => "https://gemini.google.com/app",
        initialTurnCount: 0,
        firstTokenTimeoutMs: 500,
        totalTimeoutMs: 1_000,
        settleMs: 50,
        pollIntervalMs: 25,
      }),
      (err: unknown) => err instanceof BridgeError && err.code === "RATE_LIMITED",
    );

    const domChallenge = createGeminiDom();
    await assert.rejects(
      waitForGenerationComplete({
        doc: domChallenge.window.document,
        getUrl: () => "https://accounts.google.com/v3/signin/challenge/recaptcha",
        initialTurnCount: 0,
        firstTokenTimeoutMs: 500,
        totalTimeoutMs: 1_000,
        settleMs: 50,
        pollIntervalMs: 25,
      }),
      (err: unknown) => err instanceof BridgeError && err.code === "CHALLENGE_REQUIRED",
    );
  });

  it("aborts cleanly and clicks Stop button when AbortSignal fires", async () => {
    const dom = createGeminiDom();
    const doc = dom.window.document;
    const main = doc.querySelector("main")!;
    let stopClicked = false;
    const stopBtn = doc.createElement("button");
    stopBtn.className = "stop-button";
    stopBtn.addEventListener("click", () => {
      stopClicked = true;
    });
    main.appendChild(stopBtn);

    const controller = new AbortController();
    const promise = waitForGenerationComplete({
      doc,
      getUrl: () => "https://gemini.google.com/app",
      initialTurnCount: 0,
      firstTokenTimeoutMs: 2_000,
      totalTimeoutMs: 4_000,
      settleMs: 50,
      pollIntervalMs: 25,
      signal: controller.signal,
    });

    await delay(40);
    controller.abort();

    await assert.rejects(
      promise,
      (err: unknown) => err instanceof BridgeError && err.code === "GENERATION_ABORTED",
    );
    assert.equal(stopClicked, true);
  });

  it("ignores unrelated global spinner outside active turn and emits onProgress updates", async () => {
    const dom = createGeminiDom(`<div contenteditable="true" role="textbox"></div><mat-progress-spinner></mat-progress-spinner>`);
    const doc = dom.window.document;
    const main = doc.querySelector("main")!;
    const progressTexts: string[] = [];

    const promise = waitForGenerationComplete({
      doc,
      getUrl: () => "https://gemini.google.com/app/conv123",
      initialTurnCount: 0,
      firstTokenTimeoutMs: 2_000,
      totalTimeoutMs: 3_000,
      settleMs: 80,
      pollIntervalMs: 25,
      progressThrottleMs: 0,
      onProgress: (el) => {
        progressTexts.push((el.textContent ?? "").trim());
      },
    });

    await delay(30);
    const turn = doc.createElement("model-response");
    turn.innerHTML = `<div class="markdown"><p>Hello</p></div>`;
    main.appendChild(turn);

    await delay(30);
    turn.querySelector(".markdown")!.innerHTML = `<p>Hello world</p>`;
    const actions = doc.createElement("message-actions");
    actions.innerHTML = `<button aria-label="Copy response">Copy</button>`;
    turn.appendChild(actions);

    const result = await promise;
    assert.equal(result.contentElement.textContent?.trim(), "Hello world");
    assert.ok(progressTexts.includes("Hello"));
    assert.ok(progressTexts.includes("Hello world"));
  });
});
