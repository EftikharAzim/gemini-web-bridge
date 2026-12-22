#!/usr/bin/env node
import { runCli } from "./commands.js";

const exitCode = await runCli(process.argv.slice(2));
// Avoid process.exit() on Windows Node 24 to prevent libuv UV_HANDLE_CLOSING assertion
// while undici fetch keep-alive handles finish closing.
process.exitCode = exitCode;
