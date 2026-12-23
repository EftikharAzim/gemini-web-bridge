# gemini-web-bridge

Use your own signed-in [`gemini.google.com`](https://gemini.google.com) Chrome tab from the terminal, Node/TypeScript scripts, or AI coding agents (Claude Code, Codex, Antigravity, and VS Code) — **no Gemini API key required**.

> **Heads-up:** Automating the consumer Gemini web UI is inherently fragile and not officially supported by Google. Page updates can break selectors, Google may ask you to sign in or complete a security check, and automated usage may conflict with Google's Terms of Service. Use the official Gemini API or Gemini CLI for production or high-volume workloads. This project **never** automates login, **never** steals cookies, and **never** bypasses CAPTCHAs.

---

## How It Works (30-Second Mental Model)

Think of `gemini-web-bridge` as a **remote control** for a real Gemini tab you already keep open in Chrome:

```text
You or a Coding Agent
(terminal CLI, Node SDK, MCP client, or OpenAI/Anthropic client)
          │
          │  HTTP + token on 127.0.0.1:41235
          ▼
Local Bridge Server  (packages/server)
  • Keeps requests strictly one-at-a-time (bounded FIFO queue)
  • Verifies your secret local token + blocks web origins
  • Saves redacted DOM snapshots if Gemini's UI changes
  • Logs compact request metadata only (never prompts or tokens)
          │
          │  Local WebSocket (/ws) + streaming updates
          ▼
Chrome Extension (MV3)  (packages/extension/dist)
  • Manages one Gemini tab (never reads cookies or passwords)
  • Picks model/thinking level, types your prompt, watches completion
  • Converts the final page HTML back into clean Markdown & code blocks
          │
          ▼
https://gemini.google.com  (your real signed-in Chrome session)
```

Everything stays on your machine (`127.0.0.1`), and there is no headless browser like Playwright or Puppeteer to babysit.

### Project Layout (6 Workspace Packages)

| Package | What it does |
|---|---|
| `packages/shared` | Browser-safe config, error codes (`retryable` / `requiresHumanAction`), message validation, Markdown helpers, plus Node-only helpers under `@gemini-web-bridge/shared/node` |
| `packages/server` | Local HTTP/WebSocket bridge server, FIFO queue, auth, diagnostic writer, and OpenAI/Anthropic proxy |
| `packages/extension` | Chrome Manifest V3 extension bundled by `esbuild` into `packages/extension/dist` |
| `packages/client` | TypeScript/Node SDK, auto-start daemon manager, and named-session helpers |
| `packages/mcp` | Zero-dependency stdio MCP server exposing 4 tools for coding agents |
| `packages/cli` | `gemini-web` CLI, background daemon control, and interactive terminal chat |

---

## Quick Start (4 Steps)

**You'll need:** Node.js **22+**, npm, Google Chrome (or another Chromium browser with unpacked MV3 extensions), and a Google account signed in at [`gemini.google.com`](https://gemini.google.com).

### 1. Clone, build, and install the `gemini-web` command

```bash
git clone https://github.com/EftikharAzim/gemini-web-bridge.git
cd gemini-web-bridge
npm install
npm run build
npm link --workspace=@gemini-web-bridge/cli
```

*(Prefer not to link globally? Use `npm run cli --` wherever `gemini-web` appears below.)*

### 2. Start the local bridge server

```bash
gemini-web serve --daemon
```

*(Run `gemini-web serve` without `--daemon` if you'd like to watch logs live. Local CLI and MCP commands also auto-start the daemon when it isn't running.)*

Your token, PID file, logs, saved sessions, and diagnostic snapshots live under `~/.gemini-web-bridge` (override with `GEMINI_BRIDGE_HOME`).

### 3. Load the Chrome extension & connect it

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `<path-to-repo>/packages/extension/dist`.
3. In your terminal, print your local token:
   ```bash
   gemini-web token
   ```
4. Click the **Gemini Web Bridge** icon in Chrome, paste the token, and click **Save & Reconnect**.
5. Open [`https://gemini.google.com`](https://gemini.google.com) in Chrome and sign in manually once.

> **After updating this repo:** Run `npm run build`, then click the **Reload** icon on the extension card in `chrome://extensions`.

### 4. Verify & send your first prompt

```bash
gemini-web status
gemini-web doctor
gemini-web "Explain consistent hashing in 3 short bullets"
```

---

## Everyday CLI Recipes

### Ask a question, pipe output, or attach files

```bash
# Fresh chat, Markdown output
gemini-web "Explain TCP slow start"

# Pipe any command's output straight into Gemini
git diff | gemini-web "Review this diff for bugs and edge cases"

# Read the entire prompt from stdin
echo "Summarize Raft in 3 bullets" | gemini-web -

# Attach local UTF-8 text/code files (repeatable; 512 KB/file, 1.5 MB total)
gemini-web -F src/server.ts -F src/auth.ts "Check for security issues"
```

### Choose a model & thinking level

```bash
gemini-web models                               # see what your account offers
gemini-web -m "Auto" "Quick one-line summary"
gemini-web -m "Neon" -t high "Solve this recurrence"
```

### Stream answers, extract code, or save UTF-8 directly to disk

```bash
gemini-web --stream "Write a short guide to SQLite WAL mode"
gemini-web --stream -f json "List 3 Linux commands"   # raw NDJSON events

gemini-web --code -o Dockerfile "Write a minimal Node 24 Dockerfile"
gemini-web --code-index 2 -o client.ts "Show server and client TypeScript files"
gemini-web -f json --show-meta "Reply with OK"
```

### Keep conversations going & interactive chat

```bash
gemini-web -r "Now give one pitfall"                 # continue active managed chat
gemini-web -c <conversationId> "Follow up"           # continue specific chat ID
gemini-web -s study "Teach me Go interfaces"         # named local session
gemini-web -s study "Give me a practice problem"
gemini-web -s study -r "Adopt current tab"           # bind active tab to a session name

gemini-web sessions list
gemini-web sessions rm study
gemini-web sessions clear

gemini-web chat -s work -m "Neon" -t medium          # interactive terminal chat
```

### Manage the background daemon & check UI health

```bash
gemini-web status          # server + extension connection + queue info
gemini-web doctor          # inspect DOM selectors, auth, challenge & rate-limit state
gemini-web doctor --menu   # also open the model menu & save a diagnostic snapshot
gemini-web serve --daemon  # start in the background
gemini-web stop            # graceful shutdown
gemini-web token           # print local bridge token
```

### Windows PowerShell 5.1 tip

PowerShell 5.1 defaults piped console text to ANSI instead of UTF-8. Add this to your `$PROFILE` (or run once per shell) to avoid garbled characters with `ConvertFrom-Json`:

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
```

Or use `-o <file>` to write clean UTF-8 straight to disk.

---

## Using With Coding Agents

You can connect coding agents in two different ways:

| Mode | Mental Model | Speed & Reliability | Best For |
|---|---|---|---|
| **Mode A — MCP (Recommended)** | Your existing coding agent keeps its normal brain and **calls Gemini as a tool** (e.g., second opinion, diff review, long explanation). | Fast, reliable, works everywhere | Claude Code, Codex, Antigravity, VS Code |
| **Mode B — Model Proxy (Experimental)** | Your coding agent **uses Gemini itself as the LLM backend**, including tool calls translated over `<gwb_tool_call>` tags. | Slower (~5–45s/turn), serial in one tab, rate-limit sensitive | VS Code BYOK, Codex CLI, Claude Code *(Antigravity uses built-in models; use Mode A)* |

### Mode A: MCP Server (Recommended)

`@gemini-web-bridge/mcp` runs over **stdio JSON-RPC 2.0**, has zero extra dependencies, auto-starts the local daemon, and reads `~/.gemini-web-bridge/token` directly — so **no token goes into your editor configs**. All four clients share the same Chrome tab and FIFO queue.

| MCP Tool | What it does |
|---|---|
| `gemini_prompt` | Send a prompt with optional `files`, `session`, `conversationId`, `newChat`, `model`, `thinkingLevel`, `codeOnly`, `codeIndex`, and `maxResponseChars`. Supports progress notifications and cancellation. |
| `gemini_status` | Fast check for server, extension, and queue state (optional `checkUi` / `inspectMenu`). |
| `gemini_list_models` | List models and thinking levels currently visible in your Gemini account. |
| `gemini_sessions` | `list`, `get`, `delete`, or `clear` named local sessions. |

Errors return structured JSON (`isError: true`) with `code`, `message`, `hint`, `retryable`, and `requiresHumanAction` so agents stop immediately when you need to sign in or solve a verification check.

Build first (`npm run build`), then replace `<REPO>` with the absolute path to your clone:

#### Claude Code

```bash
claude mcp add -s user gemini-web -- node "<REPO>/packages/mcp/dist/src/index.js"
```

Or in a project `.mcp.json`:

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

#### Codex CLI

```bash
codex mcp add gemini-web -- node "<REPO>/packages/mcp/dist/src/index.js"
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.gemini-web]
command = "node"
args = ["<REPO>/packages/mcp/dist/src/index.js"]
```

#### Antigravity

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

#### VS Code (Copilot Agent Mode)

Add to `.vscode/mcp.json` (or your user `mcp.json`):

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

*(A portable companion skill with workflow and error-handling guidance is included at [`skills/gemini-web/SKILL.md`](skills/gemini-web/SKILL.md).)*

### Mode B: OpenAI & Anthropic Proxy (with Tool Calling)

Because `gemini.google.com` has no native function-calling API, the proxy translates OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages requests into a strict `<gwb_tool_call>` XML/JSON protocol:

- Compacts tool schemas automatically (and trims overly long descriptions only when the catalog exceeds 24,000 chars, keeping parameter names, types, enums, combinators, and `required` intact).
- Parses calls with a single-pass fence-aware scanner so example tags inside Markdown code blocks never trigger real tool calls.
- Validates tool arguments and runs **at most 1 automatic repair turn** if Gemini emits malformed JSON or misses a required field.
- Reuses the same Gemini web thread across matching conversation prefixes via a SHA-256 `ThreadCache` (evicting consumed entries before dispatch so failed retries never fork a broken thread).
- Validates inputs and extension connectivity **before** opening SSE streams so `400`/`503` return real HTTP JSON errors; sends SSE keepalives while buffering tool-calling turns.

Replace `<TOKEN>` with the output of `gemini-web token`:

#### VS Code BYOK (`chatLanguageModels.json`)

Run **`Chat: Manage Language Models`** → **Add Models** → **Custom Endpoint** (with `chat.agentHost.byokModels.enabled` enabled):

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

#### Codex CLI (`~/.codex/config.toml`)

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

#### Claude Code (`~/.claude/settings.json`)

Leave off `/v1` — Claude Code appends `/v1/messages` and `/v1/messages/count_tokens` automatically:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:41235/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "<TOKEN>",
    "ANTHROPIC_MODEL": "Neon"
  }
}
```

---

## Using From Node / TypeScript (`@gemini-web-bridge/client`)

Packages in this monorepo are marked `"private": true` (not published to npm). Import `@gemini-web-bridge/client` from within this workspace or link it locally:

```ts
import { createClient } from "@gemini-web-bridge/client";

const client = createClient(); // defaults to http://127.0.0.1:41235 + ~/.gemini-web-bridge/token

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

for await (const event of client.promptStream({ prompt: "Summarize", session: "code-review" })) {
  if (event.type === "delta") process.stdout.write(event.delta);
}
```

---

## Reference

### Interactive Chat Commands (`gemini-web chat`)

| Command | Action |
|---|---|
| `/help` | Show available commands |
| `/new` | Start a new Gemini conversation context |
| `/models` | List available models and thinking levels |
| `/model [name]` | Show or change the model override |
| `/thinking [level]` | Show or change thinking level (`low`, `medium`, `high`, or `default`) |
| `/file <path> [prompt]` | Send a local UTF-8 file with an optional instruction |
| `/save <path>` | Save the last assistant reply as UTF-8 |
| `/session` | Print current session name, conversation ID, model, and thinking level |
| `/exit`, `/quit` | Exit chat |

### Common CLI Flags

Run `gemini-web --help` for the full list.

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

### Local HTTP API

All routes except `GET /health` require `Authorization: Bearer <token>` (`/anthropic/*` also accepts `x-api-key: <token>`).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Unauthenticated liveness probe (`{ "ok": true }`) |
| `GET` | `/v1/status` | Server, extension connection, queue length, and uptime |
| `GET` | `/v1/models` | List models and thinking levels visible in the active Gemini UI |
| `POST` | `/v1/check-ui` | Inspect DOM selectors, auth, challenge, and rate-limit state (`?menu=1` or `{ "inspectMenu": true }`) |
| `POST` | `/v1/prompt` | Queue a prompt (`stream: true` or `?stream=1` returns NDJSON events) |
| `POST` | `/v1/shutdown` | Request graceful server shutdown |
| `GET` | `/openai/v1/models` | OpenAI-format model list |
| `POST` | `/openai/v1/chat/completions` | OpenAI Chat Completions with tool-calling bridge (VS Code BYOK) |
| `POST` | `/openai/v1/responses` | OpenAI Responses with tool-calling bridge (Codex CLI) |
| `POST` | `/anthropic/v1/messages` | Anthropic Messages with tool-calling bridge (Claude Code) |
| `POST` | `/anthropic/v1/messages/count_tokens` | Fast local heuristic token estimate (does not touch Chrome) |
| `WS` | `/ws` | Extension WebSocket endpoint (`Origin` must start with `chrome-extension://`) |

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_BRIDGE_HOME` | `~/.gemini-web-bridge` | Folder for `token`, `sessions.json`, `server.pid`, `server.log`, and `diagnostics/` |
| `GEMINI_BRIDGE_URL` | `http://127.0.0.1:41235` | Default bridge server URL for CLI and SDK |
| `GEMINI_BRIDGE_HOST` | `127.0.0.1` | Host interface the bridge server binds to |
| `GEMINI_BRIDGE_PORT` | `41235` | Port the bridge server listens on |
| `GEMINI_BRIDGE_TOKEN` | *(token file)* | Override bearer token without reading the token file |
| `GEMINI_BRIDGE_AUTO_START` | `1` | Set to `0`, `false`, or `no` to disable auto-starting the daemon |
| `GEMINI_BRIDGE_WAIT_EXT_MS` | `2500` | Wait time (ms) for extension reconnection during `serve --daemon` |
| `GEMINI_BRIDGE_NON_INTERACTIVE` | `0` | Set to `1`, `true`, or `yes` so the CLI ignores open non-TTY `stdin` unless `-` is passed |
| `GEMINI_BRIDGE_ALLOWED_ROOTS` | *(unrestricted)* | Path-list (`:` POSIX, `;` Windows) restricting folders allowed for MCP `files` attachments |
| `GEMINI_BRIDGE_PROXY_DEFAULT_MODEL` | *(active UI model)* | Default Gemini model (`Model:low|medium|high`) when Mode B callers pass foreign model IDs like `claude-*` or `gpt-*` |
| `GEMINI_BRIDGE_PROXY_FIRST_TOKEN_TIMEOUT_MS` | `30000` (`60000` when thinking is `high`) | First-token timeout override (ms) for Mode B proxy requests (clamped to total timeout) |
| `GEMINI_BRIDGE_PROXY_TIMEOUT_MS` | `180000` | Total generation timeout (ms) for Mode B proxy requests |
| `GEMINI_BRIDGE_LOG_REQUESTS` | `1` (in `serve` / daemon) | Set to `0`, `false`, or `no` to disable compact metadata-only request logs |

### Exit Codes

| Exit Code | Error Code | Meaning |
|---:|---|---|
| `0` | — | Success |
| `1` | `INTERNAL_ERROR` | Unexpected failure |
| `2` | `INVALID_REQUEST` | Invalid flags/payload, empty/binary/oversized file, or missing code block |
| `3` | `UNAUTHORIZED` | Missing or mismatched bearer token |
| `4` | `AUTH_REQUIRED` | Redirected to Google Sign-In — sign in manually in Chrome |
| `5` | `CHALLENGE_REQUIRED` | Verification/CAPTCHA detected — complete manually in Chrome |
| `6` | `RATE_LIMITED` | Gemini displayed a rate/quota limit or queue is full |
| `7` | `FIRST_TOKEN_TIMEOUT` | No response started before `--first-token-timeout` (or queue wait timeout) |
| `8` | `GENERATION_TIMEOUT` | Response did not finish before `--timeout` |
| `9` | `SELECTOR_BROKEN` | Required DOM selector missing (diagnostic snapshot saved) |
| `10` | `EXTENSION_DISCONNECTED` | Bridge server unreachable or Chrome extension disconnected |
| `11` | `TAB_CLOSED` | Managed Gemini tab closed mid-request |
| `12` | `GENERATION_ABORTED` | Cancelled by caller (e.g., `Ctrl+C` or stream abort) |
| `13` | `MODEL_NOT_FOUND` | Requested model unavailable in this account (check `gemini-web models`) |

---

## Security & Privacy

- **Loopback only:** Binds to `127.0.0.1` by default — nothing on your LAN or internet can reach it.
- **Token + Origin lock:** All `/v1/*`, `/openai/*`, `/anthropic/*`, and `/ws` endpoints verify a random 256-bit hex token (`0600` file permissions on POSIX, checked with `crypto.timingSafeEqual`). WebSocket upgrades also require `Origin: chrome-extension://...` to block cross-site WebSocket hijacking (CSWSH).
- **No cookie scraping:** Login and verification checks stay completely inside your visible Chrome tab.
- **Privacy-minded logs & diagnostics:** Request logs contain only metadata (route, status, mode, cache hit/miss, model, prompt char count, tool call count, error code, duration) — **never** prompts, tool arguments, response bodies, or tokens. Diagnostic snapshots saved in `~/.gemini-web-bridge/diagnostics/` strip `<script>`/`<style>` noise, sidebar history, and redact `<input>`, `<textarea>`, and `[contenteditable]` draft text. Still review snapshots before pasting them into public GitHub issues.
- **Single-tab, text-only:** Requests run serially in one managed tab. `--file` embeds UTF-8 text into the prompt rather than uploading binaries (images/PDFs).

---

## Troubleshooting & Updating Selectors

1. **Extension shows Disconnected:** Check `gemini-web status`, confirm the token matches `gemini-web token`, verify the WebSocket URL in the popup (default `ws://127.0.0.1:41235/ws`), and click **Reconnect** in the popup.
2. **Gemini changed its UI (`SELECTOR_BROKEN`):**
   - Run `gemini-web doctor --menu` to see which selectors matched and save a redacted snapshot in `~/.gemini-web-bridge/diagnostics/`.
   - Update fallback selectors in [`packages/extension/src/selectors.ts`](packages/extension/src/selectors.ts) and bump `SELECTORS_VERSION`.
   - Run `npm run build` and `npm test`, then click **Reload** on the extension card in `chrome://extensions`.
3. **Stale daemon or port conflict:** Run `gemini-web stop`, inspect `~/.gemini-web-bridge/server.log`, and start fresh with `gemini-web serve --daemon`.

---

## Development

```bash
npm run build      # compile all packages and bundle the MV3 extension
npm run typecheck  # run tsc --noEmit across source and test configs
npm test           # run Node test suites across all packages
```

`packages/shared` (excluding `@gemini-web-bridge/shared/node`) must remain browser-safe with zero `node:*` imports so `esbuild` can bundle it into the Chrome extension.

## License

[MIT](LICENSE)
