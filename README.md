# gemini-web-bridge

Run prompts through your own authenticated [`gemini.google.com`](https://gemini.google.com) Chrome session from the terminal (`gemini-web` CLI), an interactive REPL, or a local TypeScript/Node client (`@gemini-web-bridge/client`).

> **Disclaimer:** Automating the consumer `gemini.google.com` web UI is inherently fragile and unsupported. DOM changes can break selectors, Google may ask you to re-authenticate or complete verification checks, and automated usage may conflict with Google's Terms of Service. For production or high-volume workloads, use the official Gemini API or Gemini CLI instead. This project **never** automates login, **never** extracts browser cookies, and **never** bypasses CAPTCHAs or verification checks.

## Features

- **Real browser session:** Drives your own open, signed-in Chrome tab via a lightweight Manifest V3 extension (no Playwright/Puppeteer, no cookie copying).
- **Markdown-faithful extraction:** Preserves headings, lists, tables, KaTeX math, inline code, and fenced code blocks (automatically choosing safe fence lengths).
- **Live streaming:** Stream responses incrementally to stdout (`--stream`) or consume NDJSON events (`--stream -f json`).
- **Model & thinking level selection:** List models available to your account (`gemini-web models`) and pass `-m` / `--model` and `-t` / `--thinking <low|medium|high>`.
- **Piping & file context:** Combine `stdin` pipes (e.g., `git diff | gemini-web "Review this"`) with repeatable UTF-8 `--file` attachments.
- **Code extraction & UTF-8 file output:** Pull only fenced code blocks (`--code`, `--code-index <n>`) or write UTF-8 directly to disk (`-o <file>`).
- **Conversations & named sessions:** Start fresh per prompt, reuse the active chat (`-r`), target a conversation ID (`-c`), or persist memorable names (`-s <name>`), plus an interactive terminal chat (`gemini-web chat`).
- **Local-only security & diagnostics:** Binds to `127.0.0.1` by default, enforces bearer-token auth and WebSocket `Origin` checks, and captures redacted diagnostic snapshots when UI selectors break.
- **Auto-start background daemon:** Starts automatically on local prompt/doctor/models calls (or manage explicitly with `gemini-web serve --daemon` and `gemini-web stop`).

## How It Works

```text
Coding Agents (Claude Code / Codex / Antigravity / VS Code)   /   Terminal CLI
    │ stdio MCP (4 tools)                  │ CLI + HTTP
    ▼                                      ▼
@gemini-web-bridge/mcp (packages/mcp)   gemini-web CLI (packages/cli)
    └──────────────┬───────────────────────┘
                   ▼  @gemini-web-bridge/client (auto-start daemon + HTTP/NDJSON SDK)
                   │  HTTP + Bearer token on 127.0.0.1:41235
                   ▼
Local Bridge Server (packages/server)
    ├── Bounded serial FIFO queue (prompts, models, and UI checks)
    ├── Bearer token auth + WS Origin check (chrome-extension:// only)
    ├── PID file + graceful POST /v1/shutdown
    └── Diagnostic snapshots (~/.gemini-web-bridge/diagnostics)
    │ WebSocket (/ws) + hello handshake + 20s heartbeat + streaming chunks
    ▼
Chrome Extension MV3 (packages/extension/dist)
    ├── background.js  (WebSocket client, managed Gemini tab, keepalive alarm)
    ├── content.js     (model picker, composer submit, completion FSM, DOM→Markdown)
    └── popup.html     (status badge, URL/token settings, Test Gemini UI button)
```

| Package | Role |
|---|---|
| `packages/shared` | Browser-safe config, error codes (`retryable` / `requiresHumanAction`), protocol validators, Markdown/code formatters, and Node-only helpers under `@gemini-web-bridge/shared/node` |
| `packages/server` | Local HTTP + WebSocket bridge server, bounded FIFO queue, auth, and diagnostic writer |
| `packages/extension` | Chrome Manifest V3 extension bundled with `esbuild` into `packages/extension/dist` |
| `packages/client` | TypeScript/Node SDK (`createClient`), daemon lifecycle (`ensureServerRunning`, `startDaemon`, `stopDaemon`), and session helpers |
| `packages/mcp` | Zero-dependency stdio MCP server exposing 4 tools for coding agents |
| `packages/cli` | `gemini-web` CLI, background daemon control, and interactive REPL |

## Prerequisites

- **Node.js 22+** and **npm**
- **Google Chrome** (or another Chromium browser supporting unpacked Manifest V3 extensions)
- A Google account signed in to [`https://gemini.google.com`](https://gemini.google.com)

## Quick Start

### 1. Clone, build, and link the CLI

```bash
git clone https://github.com/EftikharAzim/gemini-web-bridge.git
cd gemini-web-bridge
npm install
npm run build
npm link --workspace=@gemini-web-bridge/cli
```

*(If you prefer not to link globally, replace `gemini-web` below with `npm run cli --`.)*

### 2. Start the bridge server

```bash
# Background daemon (recommended; also auto-starts when running local commands)
gemini-web serve --daemon

# Or run in the foreground to watch logs
gemini-web serve
```

The server listens on `http://127.0.0.1:41235` and stores its token, PID file, logs, saved sessions, and diagnostic snapshots under `~/.gemini-web-bridge` (override with `GEMINI_BRIDGE_HOME`).

### 3. Load the Chrome extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `<path-to-repo>/packages/extension/dist`.
3. Run `gemini-web token` in your terminal and copy the printed token.
4. Click the **Gemini Web Bridge** extension icon in Chrome, paste the token, and click **Save & Reconnect**.
5. Open [`https://gemini.google.com`](https://gemini.google.com) in Chrome and sign in manually once.
6. Confirm everything is connected:

```bash
gemini-web status
gemini-web doctor
```

> **Note:** After pulling updates or rebuilding (`npm run build`), click the **Reload** icon on the extension card in `chrome://extensions` so Chrome loads the updated bundle.

## CLI Usage

```bash
# Basic prompt (starts a new chat, prints Markdown)
gemini-web "Explain consistent hashing"

# Pipe stdin together with an instruction
git diff | gemini-web "Review this diff for bugs and edge cases"

# Read the entire prompt from stdin
echo "Summarize Raft in 3 bullet points" | gemini-web -

# Attach local UTF-8 text/code files (repeatable; 512 KB/file, 1.5 MB total)
gemini-web -F src/server.ts -F src/auth.ts "Check for security issues"

# Live streaming output as Gemini generates
gemini-web --stream "Write a short guide to SQLite WAL mode"

# Stream raw NDJSON events (status, delta, result, error)
gemini-web --stream -f json "List 3 Linux commands"

# Inspect models/thinking levels available in your account, then select them
gemini-web models
gemini-web -m "Auto" "Quick one-line summary"
gemini-web -m "Neon" -t high "Solve this recurrence"

# Output format: markdown (default), text, or json
gemini-web -f text "Explain TCP slow start"
gemini-web -f json --show-meta "Reply with OK"

# Extract only fenced code block(s) and write UTF-8 directly to disk
gemini-web --code -o Dockerfile "Write a minimal Node 24 Dockerfile"
gemini-web --code-index 2 -o client.ts "Show server and client TypeScript files"

# Conversations & named sessions
gemini-web -r "Now give one caveat"                  # reuse active managed chat
gemini-web -c <conversationId> "Follow up"           # continue specific chat ID
gemini-web -s go-study "Teach me Go interfaces"      # create/continue named session
gemini-web -s go-study "Give me a practice problem"
gemini-web -s go-study -r "Adopt current tab"        # bind active chat to a new session name
gemini-web sessions list
gemini-web sessions rm go-study
gemini-web sessions clear

# Interactive chat REPL
gemini-web chat -s work -m "Neon" -t medium

# Daemon & health commands
gemini-web status
gemini-web doctor          # check selectors & auth/challenge/rate-limit state
gemini-web doctor --menu   # also open the model switcher and save a diagnostic snapshot
gemini-web serve --daemon
gemini-web stop
gemini-web token
```

### Interactive Chat Commands (`gemini-web chat`)

| Command | Action |
|---|---|
| `/help` | Show available commands |
| `/new` | Start a new Gemini conversation context |
| `/models` | List available models and thinking levels |
| `/model [name]` | Show or change the model override for subsequent turns |
| `/thinking [level]` | Show or change thinking level (`low`, `medium`, `high`, or `default`) |
| `/file <path> [prompt]` | Send a local UTF-8 file with an optional instruction |
| `/save <path>` | Save the last assistant reply as UTF-8 |
| `/session` | Print current session name, conversation ID, model, and thinking level |
| `/exit`, `/quit` | Exit chat |

### Common Flags

Run `gemini-web --help` for the complete list. Key prompt options:

| Flag | Description |
|---|---|
| `--new-chat` | Start a new chat (default when no session/conversation is given) |
| `-r, --reuse-chat` | Reuse the current managed Gemini chat |
| `-c, --conversation <id>` | Continue a specific Gemini conversation ID (implies `-r`) |
| `-s, --session <name>` | Map a local session name to a Gemini `conversationId` |
| `-m, --model <name>` | Select a model/mode from `gemini-web models` |
| `-t, --thinking <level>` | Set thinking level: `low`, `medium`, or `high` |
| `--stream` | Stream output as Gemini generates |
| `--code` / `--code-index <n>` | Output only extracted fenced code block(s) (1-based index) |
| `-o, --output <file>` | Write final output as UTF-8 to `<file>` |
| `-F, --file <path>` | Attach a UTF-8 text/code file (repeatable) |
| `-f, --format <fmt>` | `markdown` (default), `text`, or `json` |
| `--no-stdin` | Ignore piped `stdin` |
| `--no-auto-start` | Fail instead of auto-starting the background daemon |
| `--first-token-timeout <ms>` | First-token timeout (default: `30000`) |
| `--timeout <ms>` | Total generation timeout (default: `180000`) |
| `--settle <ms>` | Quiet debounce after completion signal (default: `700`) |
| `--url <url>` | Bridge server URL (default: `http://127.0.0.1:41235`) |
| `--token <token>` | Bearer token override |
| `--show-meta` | Print conversation ID, model, thinking level, and timing to `stderr` |

### Windows PowerShell 5.1 Tip

PowerShell 5.1 defaults piped console output to the system ANSI codepage. To avoid garbled Unicode when piping into cmdlets like `ConvertFrom-Json`, run once (or add to your `$PROFILE`):

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
```

Alternatively, pass `-o <file>` to write clean UTF-8 directly to disk.

## TypeScript / Node SDK (`@gemini-web-bridge/client`)

The packages in this monorepo are currently marked `"private": true` and are not published to npm. Use `@gemini-web-bridge/client` from within this workspace (or link it locally):

```ts
import { createClient } from "@gemini-web-bridge/client";

const client = createClient(); // defaults to http://127.0.0.1:41235 and ~/.gemini-web-bridge/token

const models = await client.listModels();
console.log(models.currentModel, models.models);

const reply = await client.prompt({
  prompt: "Review this file for bugs",
  files: ["src/index.ts"],
  session: "code-review",
  model: "Neon",
  thinkingLevel: "high",
});
console.log(reply.markdown, reply.conversationId);

for await (const event of client.promptStream({ prompt: "Summarize your findings", session: "code-review" })) {
  if (event.type === "delta") {
    process.stdout.write(event.delta);
  }
}
```

## Coding Agent Integration (MCP)

`@gemini-web-bridge/mcp` exposes your local bridge over **stdio MCP** (zero extra dependencies, auto-starts the local daemon, reads `~/.gemini-web-bridge/token` locally so no token belongs in editor configs). All four coding agents share the same single Chrome connection and bounded FIFO queue.

| MCP Tool | Purpose |
|---|---|
| `gemini_prompt` | Send a prompt with optional `files`, `session`, `conversationId`, `newChat`, `model`, `thinkingLevel`, `codeOnly`, `codeIndex`, and `maxResponseChars`. Streams MCP progress notifications and supports cancellation. |
| `gemini_status` | Fast preflight for server/extension/queue status, with optional `checkUi` / `inspectMenu` diagnostics. |
| `gemini_list_models` | List models and thinking levels currently visible in your Gemini account. |
| `gemini_sessions` | `list`, `get`, `delete`, or `clear` named local sessions. |

Errors return structured JSON (`isError: true`) including `code`, `message`, `hint`, `retryable`, and `requiresHumanAction` so agents stop immediately on sign-in, CAPTCHA, or selector errors.

Build first (`npm run build`), then replace `<REPO>` below with the absolute path to your local clone:

### Claude Code

```bash
claude mcp add -s user gemini-web -- node "<REPO>/packages/mcp/dist/src/index.js"
```

Or check in a project `.mcp.json` (extended timeout for longer reasoning turns):

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["<REPO>/packages/mcp/dist/src/index.js"],
      "timeout": 240000
    }
  }
}
```

### Codex (OpenAI Codex CLI)

```bash
codex mcp add gemini-web -- node "<REPO>/packages/mcp/dist/src/index.js"
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.gemini-web]
command = "node"
args = ["<REPO>/packages/mcp/dist/src/index.js"]
```

### Antigravity

Add to `~/.gemini/config/mcp_config.json` (verify under **Additional Options (...) > MCP Servers**):

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["<REPO>/packages/mcp/dist/src/index.js"]
    }
  }
}
```

### VS Code (Copilot Agent Mode)

Add to workspace `.vscode/mcp.json` (or your user profile `mcp.json`):

```json
{
  "servers": {
    "gemini-web": {
      "type": "stdio",
      "command": "node",
      "args": ["<REPO>/packages/mcp/dist/src/index.js"]
    }
  }
}
```

*(A companion portable skill is included at [`skills/gemini-web/SKILL.md`](skills/gemini-web/SKILL.md) with workflow and error-handling guidance for MCP and CLI fallback callers.)*

## Model Backend Proxy (Mode B — OpenAI & Anthropic Compatible)

In addition to Mode A (MCP), the local bridge server exposes OpenAI- and Anthropic-compatible proxy endpoints that translate structured tool calls over `gemini.google.com` using strict `<gwb_tool_call>` XML/JSON framing, fence-aware parsing, schema validation with 1 automatic repair retry, prefix-hashed thread reuse, and SSE keepalive buffering when tools are enabled.

> **Reality check:** Because `gemini.google.com` runs serially in a single Chrome tab (~5–45s per turn) with no native function-calling API, Mode B is slower and more rate-limit-sensitive than Mode A MCP. Use Mode A for everyday reliability; opt into Mode B when you want a client to use Gemini directly as its model backend.

Replace `<TOKEN>` below with the output of `gemini-web token`:

### VS Code BYOK (`chatLanguageModels.json`)

Run **`Chat: Manage Language Models`** → **Add Models** → **Custom Endpoint** (with `chat.agentHost.byokModels.enabled` on):

```json
[
  {
    "name": "Gemini Web Bridge",
    "vendor": "customendpoint",
    "apiKey": "${input:chat.lm.secret.GEMINI_BRIDGE_TOKEN}",
    "apiType": "chat-completions",
    "models": [
      {
        "id": "Neon",
        "name": "Gemini Web (Neon)",
        "url": "http://127.0.0.1:41235/openai/v1/chat/completions",
        "toolCalling": true,
        "vision": false,
        "maxInputTokens": 128000,
        "maxOutputTokens": 8192
      }
    ]
  }
]
```

### Codex CLI (`~/.codex/config.toml`)

Export `GEMINI_BRIDGE_TOKEN` in your shell and add:

```toml
model = "Neon"
model_provider = "gemini_web"

[model_providers.gemini_web]
name = "Gemini Web Bridge"
base_url = "http://127.0.0.1:41235/openai/v1"
wire_api = "responses"
env_key = "GEMINI_BRIDGE_TOKEN"
stream_idle_timeout_ms = 300000
```

### Claude Code (`~/.claude/settings.json`)

Omit `/v1` because Claude Code appends `/v1/messages` and `/v1/messages/count_tokens`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:41235/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "<TOKEN>",
    "ANTHROPIC_MODEL": "Neon"
  }
}
```

*(Antigravity IDE/Desktop App uses built-in managed models and does not natively target an arbitrary local OpenAI/Anthropic `base_url`; use Mode A MCP for Antigravity.)*

## Local HTTP API

All endpoints except `GET /health` require `Authorization: Bearer <token>` (`/anthropic/*` also accepts `x-api-key: <token>`).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Unauthenticated liveness probe (`{ "ok": true }`) |
| `GET` | `/v1/status` | Server, extension connection, queue length, and uptime |
| `GET` | `/v1/models` | List models and thinking levels visible in the active Gemini UI |
| `POST` | `/v1/check-ui` | Inspect DOM selectors, auth, challenge, and rate-limit state (`?menu=1` or `{ "inspectMenu": true }`) |
| `POST` | `/v1/prompt` | Queue a prompt (`stream: true` or `?stream=1` returns NDJSON events) |
| `POST` | `/v1/shutdown` | Request graceful server shutdown |
| `GET` | `/openai/v1/models` | OpenAI-format model list |
| `POST` | `/openai/v1/chat/completions` | OpenAI Chat Completions endpoint with tool-calling bridge (VS Code BYOK) |
| `POST` | `/openai/v1/responses` | OpenAI Responses endpoint with tool-calling bridge (Codex CLI) |
| `POST` | `/anthropic/v1/messages` | Anthropic Messages endpoint with tool-calling bridge (Claude Code) |
| `POST` | `/anthropic/v1/messages/count_tokens` | Fast local heuristic token estimator (does not touch Chrome) |
| `WS` | `/ws` | Extension WebSocket endpoint (`Origin` must start with `chrome-extension://`) |

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_BRIDGE_HOME` | `~/.gemini-web-bridge` | Directory for `token`, `sessions.json`, `server.pid`, `server.log`, and `diagnostics/` |
| `GEMINI_BRIDGE_URL` | `http://127.0.0.1:41235` | Default bridge server URL for CLI and client SDK |
| `GEMINI_BRIDGE_HOST` | `127.0.0.1` | Host interface the bridge server binds to |
| `GEMINI_BRIDGE_PORT` | `41235` | Port the bridge server listens on |
| `GEMINI_BRIDGE_TOKEN` | *(token file)* | Override bearer token without reading the token file |
| `GEMINI_BRIDGE_AUTO_START` | `1` | Set to `0`, `false`, or `no` to disable auto-starting the daemon |
| `GEMINI_BRIDGE_WAIT_EXT_MS` | `2500` | Wait duration (ms) for extension reconnection when running `serve --daemon` |
| `GEMINI_BRIDGE_NON_INTERACTIVE` | `0` | Set to `1`, `true`, or `yes` so the CLI does not wait on open non-TTY `stdin` unless `-` is passed |
| `GEMINI_BRIDGE_ALLOWED_ROOTS` | *(unrestricted)* | Optional path-delimiter-separated (`:` on POSIX, `;` on Windows) list of directories allowed for MCP `files` attachments |
| `GEMINI_BRIDGE_PROXY_DEFAULT_MODEL` | *(active UI model)* | Optional default Gemini model (supports `Model:low|medium|high`) used when Mode B clients send foreign model IDs like `claude-*` or `gpt-*` |

## Exit Codes

| Exit Code | Error Code | Meaning |
|---:|---|---|
| `0` | — | Success |
| `1` | `INTERNAL_ERROR` | Unexpected failure |
| `2` | `INVALID_REQUEST` | Invalid flags/payload, empty/binary/oversized file, or missing code block |
| `3` | `UNAUTHORIZED` | Missing or mismatched bearer token |
| `4` | `AUTH_REQUIRED` | Redirected to Google Sign-In — sign in manually in Chrome |
| `5` | `CHALLENGE_REQUIRED` | Verification/CAPTCHA detected — complete manually in Chrome |
| `6` | `RATE_LIMITED` | Gemini displayed a rate or quota limit banner |
| `7` | `FIRST_TOKEN_TIMEOUT` | No response started before `--first-token-timeout` |
| `8` | `GENERATION_TIMEOUT` | Response did not finish before `--timeout` |
| `9` | `SELECTOR_BROKEN` | Required DOM selector missing (diagnostic snapshot saved) |
| `10` | `EXTENSION_DISCONNECTED` | Bridge server unreachable or Chrome extension disconnected |
| `11` | `TAB_CLOSED` | Managed Gemini tab closed mid-request |
| `12` | `GENERATION_ABORTED` | Cancelled by caller (e.g., `Ctrl+C` or stream abort) |
| `13` | `MODEL_NOT_FOUND` | Requested model is unavailable in this account (check `gemini-web models`) |

## Security Model & Limitations

- **Loopback-only by default:** The HTTP and WebSocket servers bind to `127.0.0.1`. Avoid exposing the port to untrusted networks.
- **Token + Origin checks:** Every `/v1/*` HTTP route and the `/ws` handshake require the random 256-bit hex token (written with `0600` POSIX permissions and checked with `crypto.timingSafeEqual`). WebSocket upgrades also require a `chrome-extension://` `Origin` header to block cross-site WebSocket hijacking (CSWSH).
- **No credential scraping:** The extension never reads Google cookies, passwords, or auth tokens. Authentication and any security challenges stay entirely in your visible Chrome session.
- **Single-tab FIFO queue:** Prompts execute serially in one managed Gemini tab to avoid DOM collisions.
- **Text-only file attachments:** `--file` embeds UTF-8 text into the prompt rather than uploading binaries (images/PDFs) through Gemini's file picker.
- **Diagnostic privacy:** Snapshots saved under `~/.gemini-web-bridge/diagnostics` redact `<input>`/`<textarea>` values, but still contain sanitized HTML from the active Gemini page. Review snapshots before sharing them publicly in issues or PRs.

## Troubleshooting & Updating Selectors

1. **Extension shows Disconnected:** Make sure the bridge server is running (`gemini-web status`), the token matches `gemini-web token`, and the WebSocket URL in the popup matches your server port (default `ws://127.0.0.1:41235/ws`).
2. **Gemini changed its UI (`SELECTOR_BROKEN`):**
   - Run `gemini-web doctor --menu` to inspect which selectors matched and save a snapshot in `~/.gemini-web-bridge/diagnostics/`.
   - Update fallback selectors in [`packages/extension/src/selectors.ts`](packages/extension/src/selectors.ts) and bump `SELECTORS_VERSION`.
   - Rebuild (`npm run build`), run `npm test`, and click **Reload** on the extension card in `chrome://extensions`.
3. **Stale daemon or port conflict:** Run `gemini-web stop`, check `~/.gemini-web-bridge/server.log`, and restart with `gemini-web serve --daemon`.

## Development

```bash
npm run build      # compile all packages and bundle the MV3 extension
npm run typecheck  # run tsc --noEmit across source and test configs
npm test           # run Node test suites across all 5 packages
```

`packages/shared` (excluding `@gemini-web-bridge/shared/node`) must stay browser-safe with zero `node:*` imports so `esbuild` can bundle it into the Chrome extension.

## License

[MIT](LICENSE)
