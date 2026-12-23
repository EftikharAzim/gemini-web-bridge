import {
  BridgeError,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_WS_PATH,
  GEMINI_APP_URL,
  HEARTBEAT_INTERVAL_MS,
  PROTOCOL_VERSION,
  isServerMessage,
} from "@gemini-web-bridge/shared";
import type {
  DiagnosticSnapshot,
  ExtensionPromptPayload,
  ExtensionPromptResultPayload,
  ExtensionToServerMessage,
  ModelsResult,
  SerializedBridgeError,
  UiCheckResult,
} from "@gemini-web-bridge/shared";
import { SELECTORS_VERSION, parseConversationIdFromUrl } from "./selectors.js";

const DEFAULT_WS_URL = `ws://${DEFAULT_HOST}:${DEFAULT_PORT}${DEFAULT_WS_PATH}`;
const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const KEEPALIVE_ALARM = "gemini-web-bridge-keepalive";

type ConnectionState = "disconnected" | "connecting" | "connected" | "auth_error";

interface StoredSettings {
  serverUrl: string;
  token: string;
}

interface ActiveRun {
  requestId: string;
  tabId: number | null;
  cancelled: boolean;
}

let socket: WebSocket | null = null;
let connectionState: ConnectionState = "disconnected";
let lastError: string | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let activeRun: ActiveRun | null = null;
let connectPromise: Promise<void> | null = null;
let connectAttemptId = 0;

function setBadge(state: ConnectionState): void {
  const config: Record<ConnectionState, { text: string; color: string }> = {
    connected: { text: "ON", color: "#15803d" },
    connecting: { text: "...", color: "#a16207" },
    disconnected: { text: "OFF", color: "#64748b" },
    auth_error: { text: "ERR", color: "#b91c1c" },
  };
  const { text, color } = config[state];
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color });
}

async function getSettings(): Promise<StoredSettings> {
  const stored = await chrome.storage.local.get(["serverUrl", "token"]);
  const serverUrl =
    typeof stored.serverUrl === "string" && stored.serverUrl.trim().length > 0
      ? stored.serverUrl.trim()
      : DEFAULT_WS_URL;
  const token = typeof stored.token === "string" ? stored.token.trim() : "";
  return { serverUrl, token };
}

async function getManagedTabId(): Promise<number | null> {
  const stored = await chrome.storage.session.get(["managedTabId"]);
  return typeof stored.managedTabId === "number" ? stored.managedTabId : null;
}

async function setManagedTabId(tabId: number | null): Promise<void> {
  if (tabId === null) {
    await chrome.storage.session.remove(["managedTabId"]);
  } else {
    await chrome.storage.session.set({ managedTabId: tabId });
  }
}

async function setLastConversationId(conversationId: string | null): Promise<void> {
  if (conversationId) {
    await chrome.storage.session.set({ lastConversationId: conversationId });
  } else {
    await chrome.storage.session.remove(["lastConversationId"]);
  }
}

function sendToServer(message: ExtensionToServerMessage): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      sendToServer({ type: "ping", ts: Date.now() });
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) {
    return;
  }
  const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempts, 5));
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delayMs);
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function isAuthOrChallengeUrl(url: string | undefined): "auth" | "challenge" | null {
  if (!url) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "accounts.google.com" && parsed.pathname.includes("/signin/challenge")) {
      return "challenge";
    }
    if (parsed.hostname.endsWith("google.com") && parsed.pathname.startsWith("/sorry")) {
      return "challenge";
    }
    if (parsed.hostname === "accounts.google.com") {
      return "auth";
    }
  } catch {
    return null;
  }
  return null;
}

function isGeminiUrl(url: string | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.hostname === "gemini.google.com";
  } catch {
    return false;
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 25_000): Promise<chrome.tabs.Tab> {
  return new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const evaluateTab = (tab: chrome.tabs.Tab, candidateUrl?: string) => {
      if (settled) {
        return;
      }
      const redirectKind = isAuthOrChallengeUrl(candidateUrl ?? tab.url);
      if (redirectKind === "challenge") {
        settled = true;
        cleanup();
        reject(
          new BridgeError(
            "CHALLENGE_REQUIRED",
            "Google redirected the Gemini tab to a verification/CAPTCHA page.",
          ),
        );
        return;
      }
      if (redirectKind === "auth") {
        settled = true;
        cleanup();
        reject(
          new BridgeError(
            "AUTH_REQUIRED",
            "Google redirected the Gemini tab to Sign-In. Sign in manually in Chrome.",
          ),
        );
        return;
      }
      if (tab.status === "complete") {
        settled = true;
        cleanup();
        resolve(tab);
      }
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new BridgeError(
          "FIRST_TOKEN_TIMEOUT",
          `Timed out waiting for Gemini tab to finish loading (${timeoutMs}ms).`,
        ),
      );
    }, timeoutMs);

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId || settled) {
        return;
      }
      evaluateTab(
        changeInfo.status === "complete" ? { ...tab, status: "complete" } : tab,
        tab.url ?? changeInfo.url,
      );
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId !== tabId || settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new BridgeError("TAB_CLOSED", "The managed Gemini tab was closed while loading."));
    };

    // Register listeners BEFORE checking current tab state to avoid missing fast loads.
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    const checkCurrent = () => {
      if (settled) {
        return;
      }
      void chrome.tabs
        .get(tabId)
        .then((tab) => evaluateTab(tab))
        .catch(() => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(
              new BridgeError("TAB_CLOSED", "The managed Gemini tab was closed while loading."),
            );
          }
        });
    };

    pollTimer = setInterval(checkCurrent, 500);
    checkCurrent();
  });
}

async function getOrCreateManagedTab(): Promise<chrome.tabs.Tab> {
  const existingId = await getManagedTabId();
  if (existingId !== null) {
    try {
      const tab = await chrome.tabs.get(existingId);
      if (tab.id !== undefined) {
        return tab;
      }
    } catch {
      await setManagedTabId(null);
    }
  }

  // Reuse an already-open Gemini tab if one exists before creating a new background tab.
  const openTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const candidate = openTabs.find((tab) => tab.id !== undefined);
  if (candidate && candidate.id !== undefined) {
    await setManagedTabId(candidate.id);
    return candidate;
  }

  const created = await chrome.tabs.create({ url: GEMINI_APP_URL, active: false });
  if (created.id !== undefined) {
    await setManagedTabId(created.id);
  }
  return created;
}

async function ensureGeminiTabForPrompt(payload: ExtensionPromptPayload): Promise<chrome.tabs.Tab> {
  let tab = await getOrCreateManagedTab();
  const tabId = tab.id;
  if (tabId === undefined) {
    throw new BridgeError("INTERNAL_ERROR", "Chrome did not return a valid tab ID.");
  }

  let targetUrl: string | null = null;
  if (payload.mode === "new") {
    // Fast-path: avoid full page reload on an already-loaded Gemini tab via SPA new-chat reset.
    if (isGeminiUrl(tab.url) && !isAuthOrChallengeUrl(tab.url)) {
      try {
        tab = await waitForTabComplete(tabId, 10_000);
        await ensureContentScriptReady(tabId);
        const spaRes = (await chrome.tabs.sendMessage(tabId, {
          type: "PREPARE_NEW_CHAT",
        })) as
          | { ok: true; prepared: boolean }
          | { ok: false; error: SerializedBridgeError }
          | undefined;
        if (spaRes && !spaRes.ok) {
          throw BridgeError.fromSerialized(spaRes.error);
        }
        if (spaRes?.ok && spaRes.prepared) {
          return tab;
        }
      } catch (err) {
        if (
          err instanceof BridgeError &&
          (err.code === "AUTH_REQUIRED" || err.code === "CHALLENGE_REQUIRED")
        ) {
          throw err;
        }
        // Fall through to full navigation below.
      }
    }
    targetUrl = GEMINI_APP_URL;
  } else if (payload.conversationId) {
    const currentConvId = parseConversationIdFromUrl(tab.url ?? "");
    if (currentConvId !== payload.conversationId) {
      targetUrl = `${GEMINI_APP_URL}/${payload.conversationId}`;
    }
  } else if (!isGeminiUrl(tab.url)) {
    targetUrl = GEMINI_APP_URL;
  }

  if (targetUrl) {
    tab = (await chrome.tabs.update(tabId, { url: targetUrl })) ?? tab;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  tab = await waitForTabComplete(tabId);

  const redirectKind = isAuthOrChallengeUrl(tab.url);
  if (redirectKind === "challenge") {
    throw new BridgeError(
      "CHALLENGE_REQUIRED",
      "Google requested human verification or a CAPTCHA challenge.",
    );
  }
  if (redirectKind === "auth") {
    throw new BridgeError(
      "AUTH_REQUIRED",
      "Gemini session is signed out or redirected to Google Sign-In.",
    );
  }

  return tab;
}

async function ensureContentScriptReady(tabId: number): Promise<void> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, { type: "PING_CONTENT" })) as
      | { ok?: boolean }
      | undefined;
    if (response?.ok) {
      return;
    }
  } catch {
    // Fall through to dynamic injection.
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });

  // Confirm content script listener is registered.
  const verify = (await chrome.tabs.sendMessage(tabId, { type: "PING_CONTENT" })) as
    | { ok?: boolean }
    | undefined;
  if (!verify?.ok) {
    throw new BridgeError("INTERNAL_ERROR", "Failed to initialize content script on Gemini tab.");
  }
}

function sendPromptError(
  requestId: string,
  error: SerializedBridgeError,
  diagnostic?: DiagnosticSnapshot,
): void {
  sendToServer({
    type: "prompt_error",
    requestId,
    error,
    ...(diagnostic ? { diagnostic } : {}),
  });
}

function cancelActiveRun(): void {
  if (!activeRun) {
    return;
  }
  const run = activeRun;
  run.cancelled = true;
  activeRun = null;
  if (run.tabId !== null) {
    void chrome.tabs
      .sendMessage(run.tabId, { type: "CANCEL_PROMPT", requestId: run.requestId })
      .catch(() => {
        // Tab may already be closed or navigating.
      });
  }
}

async function handleRunPrompt(payload: ExtensionPromptPayload): Promise<void> {
  if (activeRun) {
    sendPromptError(
      payload.requestId,
      new BridgeError(
        "INTERNAL_ERROR",
        `Extension is already executing request ${activeRun.requestId}.`,
        { requestId: payload.requestId },
      ).toJSON(),
    );
    return;
  }

  const runSocket = socket;
  const run: ActiveRun = { requestId: payload.requestId, tabId: null, cancelled: false };
  activeRun = run;

  try {
    const tab = await ensureGeminiTabForPrompt(payload);
    const tabId = tab.id!;
    await ensureContentScriptReady(tabId);
    if (run.cancelled || socket !== runSocket) {
      return;
    }

    run.tabId = tabId;

    const response = (await chrome.tabs.sendMessage(tabId, {
      type: "EXECUTE_PROMPT",
      payload,
    })) as
      | { ok: true; result: ExtensionPromptResultPayload }
      | { ok: false; error: SerializedBridgeError; diagnostic?: DiagnosticSnapshot }
      | undefined;

    if (run.cancelled || socket !== runSocket) {
      return;
    }

    if (!response) {
      throw new BridgeError("TAB_CLOSED", "Content script did not respond before closing.", {
        requestId: payload.requestId,
      });
    }

    if (response.ok) {
      await setLastConversationId(response.result.conversationId);
      sendToServer({ type: "prompt_result", payload: response.result });
    } else {
      sendPromptError(payload.requestId, response.error, response.diagnostic);
    }
  } catch (err) {
    if (run.cancelled || socket !== runSocket) {
      return;
    }
    if (err instanceof BridgeError) {
      sendPromptError(payload.requestId, { ...err.toJSON(), requestId: payload.requestId });
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      // If the tab died mid-execution, report TAB_CLOSED instead of a generic error.
      const code = /receiving end does not exist|no tab with id/i.test(msg)
        ? "TAB_CLOSED"
        : "INTERNAL_ERROR";
      sendPromptError(
        payload.requestId,
        new BridgeError(code, msg, { requestId: payload.requestId }).toJSON(),
      );
    }
  } finally {
    if (activeRun === run) {
      activeRun = null;
    }
  }
}

async function handleCancelPrompt(requestId: string): Promise<void> {
  if (!activeRun || activeRun.requestId !== requestId) {
    return;
  }
  activeRun.cancelled = true;
  if (activeRun.tabId === null) {
    return;
  }
  try {
    await chrome.tabs.sendMessage(activeRun.tabId, { type: "CANCEL_PROMPT", requestId });
  } catch {
    // Tab may already be closed or navigating.
  }
}

async function handleListModels(requestId: string): Promise<void> {
  const sendModelsError = (error: SerializedBridgeError, diagnostic?: DiagnosticSnapshot) => {
    sendToServer({
      type: "models_error",
      requestId,
      error,
      ...(diagnostic ? { diagnostic } : {}),
    });
  };

  try {
    let tab = await getOrCreateManagedTab();
    const tabId = tab.id;
    if (tabId === undefined) {
      throw new BridgeError("INTERNAL_ERROR", "Chrome did not return a valid tab ID.", {
        requestId,
      });
    }

    if (!isGeminiUrl(tab.url) && !isAuthOrChallengeUrl(tab.url)) {
      tab = (await chrome.tabs.update(tabId, { url: GEMINI_APP_URL })) ?? tab;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    tab = await waitForTabComplete(tabId, 20_000);
    const redirectKind = isAuthOrChallengeUrl(tab.url);
    if (redirectKind === "challenge") {
      throw new BridgeError(
        "CHALLENGE_REQUIRED",
        "Google requested human verification or a CAPTCHA challenge.",
        { requestId },
      );
    }
    if (redirectKind === "auth") {
      throw new BridgeError(
        "AUTH_REQUIRED",
        "Gemini session is signed out or redirected to Google Sign-In.",
        { requestId },
      );
    }

    await ensureContentScriptReady(tabId);
    const response = (await chrome.tabs.sendMessage(tabId, { type: "LIST_MODELS" })) as
      | { ok: true; models: ModelsResult }
      | { ok: false; error: SerializedBridgeError; diagnostic?: DiagnosticSnapshot }
      | undefined;

    if (!response) {
      throw new BridgeError("TAB_CLOSED", "Content script did not respond.", { requestId });
    }
    if (response.ok) {
      sendToServer({ type: "models_result", requestId, result: response.models });
    } else {
      sendModelsError(response.error, response.diagnostic);
    }
  } catch (err) {
    if (err instanceof BridgeError) {
      sendModelsError({ ...err.toJSON(), requestId });
    } else {
      sendModelsError(
        new BridgeError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err), {
          requestId,
        }).toJSON(),
      );
    }
  }
}

async function runUiCheck(inspectMenu = false): Promise<UiCheckResult> {
  try {
    let tab = await getOrCreateManagedTab();
    const tabId = tab.id;
    if (tabId === undefined) {
      throw new Error("Could not acquire a Gemini tab.");
    }

    if (!isGeminiUrl(tab.url) && !isAuthOrChallengeUrl(tab.url)) {
      tab = (await chrome.tabs.update(tabId, { url: GEMINI_APP_URL })) ?? tab;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    try {
      tab = await waitForTabComplete(tabId, 20_000);
    } catch (err) {
      if (err instanceof BridgeError && err.code === "AUTH_REQUIRED") {
        const refreshed = await chrome.tabs.get(tabId).catch(() => null);
        return {
          ok: false,
          url: refreshed?.url ?? null,
          conversationId: null,
          authRequired: true,
          challengeRequired: false,
          rateLimited: null,
          selectors: [],
          selectorsVersion: SELECTORS_VERSION,
          error: err.message,
        };
      }
      if (err instanceof BridgeError && err.code === "CHALLENGE_REQUIRED") {
        const refreshed = await chrome.tabs.get(tabId).catch(() => null);
        return {
          ok: false,
          url: refreshed?.url ?? null,
          conversationId: null,
          authRequired: false,
          challengeRequired: true,
          rateLimited: null,
          selectors: [],
          selectorsVersion: SELECTORS_VERSION,
          error: err.message,
        };
      }
      throw err;
    }

    const redirectKind = isAuthOrChallengeUrl(tab.url);
    if (redirectKind) {
      return {
        ok: false,
        url: tab.url ?? null,
        conversationId: null,
        authRequired: redirectKind === "auth",
        challengeRequired: redirectKind === "challenge",
        rateLimited: null,
        selectors: [],
        selectorsVersion: SELECTORS_VERSION,
        error:
          redirectKind === "auth"
            ? "Redirected to Google Sign-In."
            : "Redirected to Google verification/CAPTCHA page.",
      };
    }

    await ensureContentScriptReady(tabId);
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: "CHECK_UI",
      ...(inspectMenu ? { inspectMenu: true } : {}),
    })) as
      | { ok: true; uiCheck: UiCheckResult }
      | { ok: false; error: SerializedBridgeError }
      | undefined;

    if (!response) {
      throw new Error("No response from Gemini tab content script.");
    }
    if (!response.ok) {
      return {
        ok: false,
        url: tab.url ?? null,
        conversationId: parseConversationIdFromUrl(tab.url ?? ""),
        authRequired: false,
        challengeRequired: false,
        rateLimited: null,
        selectors: [],
        selectorsVersion: SELECTORS_VERSION,
        error: response.error.message,
      };
    }
    return response.uiCheck;
  } catch (err) {
    return {
      ok: false,
      url: null,
      conversationId: null,
      authRequired: false,
      challengeRequired: false,
      rateLimited: null,
      selectors: [],
      selectorsVersion: SELECTORS_VERSION,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function connect(force = false): Promise<void> {
  if (
    !force &&
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  // Coalesce concurrent non-forced connect() triggers while chrome.storage.local is still resolving.
  if (!force && connectPromise !== null) {
    return connectPromise;
  }

  const attemptId = ++connectAttemptId;
  const run = async (): Promise<void> => {
    clearReconnectTimer();
    if (socket) {
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
      socket = null;
      cancelActiveRun();
    }

    const settings = await getSettings();
    if (attemptId !== connectAttemptId) {
      return;
    }
    if (!settings.token) {
      connectionState = "auth_error";
      lastError = "No bridge token configured. Run `gemini-web token` and paste it below.";
      setBadge(connectionState);
      return;
    }

    connectionState = "connecting";
    lastError = null;
    setBadge(connectionState);

    let ws: WebSocket;
    try {
      ws = new WebSocket(settings.serverUrl);
    } catch (err) {
      connectionState = "disconnected";
      lastError = err instanceof Error ? err.message : String(err);
      setBadge(connectionState);
      scheduleReconnect();
      return;
    }

    socket = ws;

    ws.addEventListener("open", () => {
      if (socket !== ws) {
        return;
      }
      sendToServer({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token: settings.token,
        extensionVersion: EXTENSION_VERSION,
      });
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isServerMessage(parsed)) {
        return;
      }

      switch (parsed.type) {
        case "hello_ack":
          connectionState = "connected";
          lastError = null;
          reconnectAttempts = 0;
          setBadge(connectionState);
          startHeartbeat();
          break;
        case "pong":
          break;
        case "run_prompt":
          void handleRunPrompt(parsed.payload);
          break;
        case "cancel_prompt":
          void handleCancelPrompt(parsed.requestId);
          break;
        case "check_ui":
          void runUiCheck(Boolean(parsed.inspectMenu)).then((result) => {
            sendToServer({ type: "ui_check_result", requestId: parsed.requestId, result });
          });
          break;
        case "list_models":
          void handleListModels(parsed.requestId);
          break;
      }
    });

    ws.addEventListener("close", (event) => {
      if (socket !== ws) {
        return;
      }
      socket = null;
      stopHeartbeat();
      cancelActiveRun();

      if (event.code === 4001) {
        connectionState = "auth_error";
        lastError =
          "Bridge server rejected token (4001). Verify the token matches `gemini-web token`.";
        setBadge(connectionState);
        return;
      }

      connectionState = "disconnected";
      lastError = event.reason || `Disconnected (code ${event.code}).`;
      setBadge(connectionState);
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      if (socket !== ws) {
        return;
      }
      lastError = "Could not connect to the local bridge server. Is `gemini-web serve` running?";
    });
  };

  const pending = run().finally(() => {
    if (connectPromise === pending) {
      connectPromise = null;
    }
  });
  connectPromise = pending;
  return pending;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void getManagedTabId().then((managed) => {
    if (managed === tabId) {
      void setManagedTabId(null);
    }
  });
  if (activeRun && activeRun.tabId === tabId) {
    const run = activeRun;
    run.cancelled = true;
    activeRun = null;
    sendPromptError(
      run.requestId,
      new BridgeError("TAB_CLOSED", "The managed Gemini tab was closed during generation.", {
        requestId: run.requestId,
      }).toJSON(),
    );
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!activeRun || activeRun.tabId !== tabId) {
    return;
  }
  const redirectKind = isAuthOrChallengeUrl(changeInfo.url ?? tab.url);
  if (!redirectKind) {
    return;
  }
  const run = activeRun;
  run.cancelled = true;
  activeRun = null;
  sendPromptError(
    run.requestId,
    new BridgeError(
      redirectKind === "challenge" ? "CHALLENGE_REQUIRED" : "AUTH_REQUIRED",
      redirectKind === "challenge"
        ? "Gemini tab redirected to a verification/CAPTCHA challenge."
        : "Gemini tab redirected to Google Sign-In.",
      { requestId: run.requestId },
    ).toJSON(),
  );
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (connectionState !== "auth_error") {
      void connect();
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connect();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connect();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.type === "GET_STATE") {
    void (async () => {
      const settings = await getSettings();
      const session = await chrome.storage.session.get(["managedTabId", "lastConversationId"]);
      sendResponse({
        connectionState,
        lastError,
        serverUrl: settings.serverUrl,
        token: settings.token,
        managedTabId: session.managedTabId ?? null,
        lastConversationId: session.lastConversationId ?? null,
        extensionVersion: EXTENSION_VERSION,
      });
    })();
    return true;
  }

  if (message.type === "SAVE_SETTINGS") {
    void (async () => {
      const serverUrl =
        typeof message.serverUrl === "string" && message.serverUrl.trim().length > 0
          ? message.serverUrl.trim()
          : DEFAULT_WS_URL;
      const token = typeof message.token === "string" ? message.token.trim() : "";
      await chrome.storage.local.set({ serverUrl, token });
      reconnectAttempts = 0;
      await connect(true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === "RECONNECT") {
    void (async () => {
      reconnectAttempts = 0;
      await connect(true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === "PROMPT_CHUNK") {
    if (
      typeof message.requestId === "string" &&
      typeof message.delta === "string" &&
      typeof message.markdown === "string" &&
      typeof message.text === "string"
    ) {
      sendToServer({
        type: "prompt_chunk",
        requestId: message.requestId,
        delta: message.delta,
        markdown: message.markdown,
        text: message.text,
      });
    }
    return false;
  }

  if (message.type === "RUN_UI_CHECK") {
    void runUiCheck().then((result) => {
      sendResponse({ ok: true, result });
    });
    return true;
  }

  return false;
});

void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
void connect();
