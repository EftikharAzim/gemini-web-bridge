import fs from "node:fs";
import path from "node:path";
import { DEFAULT_HOST, DEFAULT_PORT, DEFAULT_WS_PATH } from "@gemini-web-bridge/shared";
import { formatHostForUrl, resolvePidPath } from "@gemini-web-bridge/shared/node";
import { createBridgeServer } from "./http-server.js";

const host = process.env.GEMINI_BRIDGE_HOST?.trim() || DEFAULT_HOST;
const portRaw = process.env.GEMINI_BRIDGE_PORT?.trim();
const port = portRaw ? Number.parseInt(portRaw, 10) : DEFAULT_PORT;

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid GEMINI_BRIDGE_PORT: ${portRaw}`);
  process.exit(2);
}

const pidPath = resolvePidPath();
let shuttingDown = false;

function removePidFile(): void {
  try {
    fs.unlinkSync(pidPath);
  } catch {
    // Ignore missing/locked pid files on exit.
  }
}

const logReqEnv = process.env.GEMINI_BRIDGE_LOG_REQUESTS?.trim().toLowerCase();
const logRequests = logReqEnv !== "0" && logReqEnv !== "false" && logReqEnv !== "no";

const bridge = createBridgeServer({
  host,
  port,
  logRequests,
  onShutdownRequested: () => {
    void shutdown("HTTP_SHUTDOWN");
  },
});

const shutdown = async (signal: string) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`\nReceived ${signal}, shutting down...`);
  try {
    await bridge.stop();
  } finally {
    removePidFile();
  }
  process.exitCode = 0;
  setTimeout(() => process.exit(0), 500).unref();
};

const addr = await bridge.start();
fs.mkdirSync(path.dirname(pidPath), { recursive: true });
fs.writeFileSync(
  pidPath,
  `${JSON.stringify({ pid: process.pid, host: addr.host, port: addr.port, url: addr.url, startedAt: new Date().toISOString() }, null, 2)}\n`,
  "utf8",
);

console.log(`gemini-web-bridge server listening on ${addr.url}`);
console.log(`WebSocket endpoint: ws://${formatHostForUrl(addr.host)}:${addr.port}${DEFAULT_WS_PATH}`);
console.log(`Token file: ${bridge.tokenPath}`);
console.log(`PID file: ${pidPath}`);
console.log(`Diagnostics dir: ${bridge.diagnosticsDir}`);
console.log("Run `gemini-web token` to print the token for the Chrome extension popup.");

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("exit", removePidFile);
