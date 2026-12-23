import type { UiCheckResult } from "@gemini-web-bridge/shared";

interface PopupState {
  connectionState: "disconnected" | "connecting" | "connected" | "auth_error";
  lastError: string | null;
  serverUrl: string;
  token: string;
  managedTabId: number | null;
  lastConversationId: string | null;
  extensionVersion: string;
}

const badgeEl = document.getElementById("status-badge") as HTMLElement;
const errorBoxEl = document.getElementById("error-box") as HTMLElement;
const serverUrlInput = document.getElementById("server-url") as HTMLInputElement;
const tokenInput = document.getElementById("token") as HTMLInputElement;
const saveBtn = document.getElementById("save-btn") as HTMLButtonElement;
const reconnectBtn = document.getElementById("reconnect-btn") as HTMLButtonElement;
const checkBtn = document.getElementById("check-btn") as HTMLButtonElement;
const checkOutputEl = document.getElementById("check-output") as HTMLElement;
const metaEl = document.getElementById("meta") as HTMLElement;

const STATE_LABELS: Record<PopupState["connectionState"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  disconnected: "Disconnected",
  auth_error: "Auth Error",
};

function renderState(state: PopupState, populateInputs: boolean): void {
  badgeEl.textContent = STATE_LABELS[state.connectionState];
  badgeEl.className = `badge ${state.connectionState}`;

  if (state.lastError) {
    errorBoxEl.textContent = state.lastError;
    errorBoxEl.classList.remove("hidden");
  } else {
    errorBoxEl.classList.add("hidden");
  }

  if (populateInputs) {
    serverUrlInput.value = state.serverUrl;
    tokenInput.value = state.token;
  }

  const parts = [`v${state.extensionVersion}`];
  if (state.managedTabId !== null) {
    parts.push(`tab #${state.managedTabId}`);
  }
  if (state.lastConversationId) {
    parts.push(`conv ${state.lastConversationId}`);
  }
  metaEl.textContent = parts.join(" · ");
}

async function refreshState(populateInputs = false): Promise<void> {
  try {
    const state = (await chrome.runtime.sendMessage({ type: "GET_STATE" })) as
      | PopupState
      | undefined;
    if (state) {
      renderState(state, populateInputs);
    }
  } catch {
    // Ignore transient errors while the MV3 service worker wakes up.
  }
}

function formatUiCheck(result: UiCheckResult): string {
  const lines: string[] = [
    `status: ${result.ok ? "OK" : "FAIL"}`,
    `selectors: ${result.selectorsVersion}`,
    `authRequired: ${result.authRequired}`,
    `challengeRequired: ${result.challengeRequired}`,
    `rateLimited: ${result.rateLimited ?? "no"}`,
  ];
  if (result.url) {
    lines.push(`url: ${result.url}`);
  }
  if (result.error) {
    lines.push(`error: ${result.error}`);
  }
  if (result.selectors.length > 0) {
    lines.push("");
    for (const item of result.selectors) {
      const mark = item.matched ? "OK" : "--";
      lines.push(`[${mark}] ${item.key} (n=${item.count})`);
    }
  }
  return lines.join("\n");
}

saveBtn.addEventListener("click", () => {
  void (async () => {
    saveBtn.disabled = true;
    try {
      await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        serverUrl: serverUrlInput.value.trim(),
        token: tokenInput.value.trim(),
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await refreshState(false);
    } finally {
      saveBtn.disabled = false;
    }
  })();
});

reconnectBtn.addEventListener("click", () => {
  void (async () => {
    reconnectBtn.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: "RECONNECT" });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await refreshState(false);
    } finally {
      reconnectBtn.disabled = false;
    }
  })();
});

checkBtn.addEventListener("click", () => {
  void (async () => {
    checkBtn.disabled = true;
    checkOutputEl.classList.remove("hidden");
    checkOutputEl.textContent = "Checking Gemini tab...";
    try {
      const response = (await chrome.runtime.sendMessage({ type: "RUN_UI_CHECK" })) as {
        ok: boolean;
        result: UiCheckResult;
      };
      checkOutputEl.textContent = formatUiCheck(response.result);
    } catch (err) {
      checkOutputEl.textContent = `Check failed: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      checkBtn.disabled = false;
    }
  })();
});

void refreshState(true);
setInterval(() => {
  void refreshState(false);
}, 1_500);
