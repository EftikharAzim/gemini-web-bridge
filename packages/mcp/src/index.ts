#!/usr/bin/env node
import { createMcpServer } from "./server.js";

const server = createMcpServer({
  input: process.stdin,
  output: process.stdout,
});

const onSignal = () => {
  server.close();
};

process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

await server.closed;
process.off("SIGINT", onSignal);
process.off("SIGTERM", onSignal);
// Avoid process.exit() on Windows Node 24 so undici fetch keep-alive handles can finish closing cleanly.
process.exitCode = 0;
