---
name: gemini-web
description: Delegate prompts, code reviews, or second opinions to the user's authenticated gemini.google.com Chrome session via the gemini-web-bridge MCP tools (gemini_prompt, gemini_status, gemini_list_models, gemini_sessions) or non-interactive gemini-web CLI.
---

# Gemini Web Bridge

Use this skill when the user asks to consult Gemini via their browser session or get a second opinion from `gemini.google.com`.

## Preferred Path: MCP Tools

1. **Preflight when unsure:** Call `gemini_status` first (set `checkUi: true` only when diagnosing UI or auth issues; it shares the single-tab queue).
2. **Discover models:** Call `gemini_list_models` before passing `model` or `thinkingLevel` so you never guess account-specific names.
3. **Run a prompt:** Call `gemini_prompt`:
   - Leave `session` and `conversationId` unset for isolated, one-shot questions (starts a fresh chat).
   - Pass a scoped `session` name (or returned `conversationId`) only for intentional multi-turn follow-ups.
   - Pass `files` only for relevant UTF-8 text/code files (512 KB/file, 1.5 MB total).
   - Use `codeOnly: true` / `codeIndex` or `maxResponseChars` to protect your context budget.
4. **Manage sessions:** Use `gemini_sessions` (`list`, `get`, `delete`, `clear`).

## CLI Fallback (Only If MCP Is Unavailable)

Always prevent open-pipe `stdin` hangs and request structured JSON:

```bash
GEMINI_BRIDGE_NON_INTERACTIVE=1 gemini-web --no-stdin -f json "Your prompt"
```

Pass `--no-auto-start` if the environment must not spawn background daemons, and `--file <path>` for UTF-8 attachments.

## Error Handling Rules

Inspect `error.code`, `error.retryable`, and `error.requiresHumanAction`:

- **Stop immediately and ask the user** (`requiresHumanAction: true`, never retry in a loop):
  - `AUTH_REQUIRED` — Google Sign-In required in Chrome.
  - `CHALLENGE_REQUIRED` — human verification/CAPTCHA required in Chrome.
  - `SELECTOR_BROKEN` — Gemini DOM changed; point the user to `gemini_status({ checkUi: true, inspectMenu: true })` and `diagnosticPath`.
  - `UNAUTHORIZED` — bridge token mismatch.
  - `EXTENSION_DISCONNECTED` — Chrome or extension is not connected (one check after advising or waiting briefly is enough; do not loop).
- **Non-retryable input errors:** `INVALID_REQUEST`, `MODEL_NOT_FOUND` (call `gemini_list_models` first), `GENERATION_ABORTED`.
- **Retry at most once** after checking `gemini_status`: `RATE_LIMITED` (after waiting), `FIRST_TOKEN_TIMEOUT`, `GENERATION_TIMEOUT`, `TAB_CLOSED`.
