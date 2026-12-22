import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const distDir = path.join(pkgRoot, "dist");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const sharedConfig = {
  bundle: true,
  platform: "browser",
  target: "chrome120",
  sourcemap: true,
  logLevel: "info",
};

await Promise.all([
  esbuild.build({
    ...sharedConfig,
    entryPoints: [path.join(pkgRoot, "src/background.ts")],
    outfile: path.join(distDir, "background.js"),
    format: "esm",
  }),
  esbuild.build({
    ...sharedConfig,
    entryPoints: [path.join(pkgRoot, "src/content.ts")],
    outfile: path.join(distDir, "content.js"),
    format: "iife",
  }),
  esbuild.build({
    ...sharedConfig,
    entryPoints: [path.join(pkgRoot, "src/popup.ts")],
    outfile: path.join(distDir, "popup.js"),
    format: "iife",
  }),
]);

fs.copyFileSync(path.join(pkgRoot, "manifest.json"), path.join(distDir, "manifest.json"));
fs.copyFileSync(path.join(pkgRoot, "popup.html"), path.join(distDir, "popup.html"));
