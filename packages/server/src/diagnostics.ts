import fs from "node:fs";
import path from "node:path";
import { MAX_DIAGNOSTIC_FILES } from "@gemini-web-bridge/shared";
import type { DiagnosticSnapshot } from "@gemini-web-bridge/shared";

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "unknown";
}

function pruneOldDiagnostics(diagnosticsDir: string, maxFiles: number): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(diagnosticsDir, { withFileTypes: true });
  } catch {
    return;
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => {
      const fullPath = path.join(diagnosticsDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        return { fullPath, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  const overflow = files.length - maxFiles;
  for (let i = 0; i < overflow; i += 1) {
    const target = files[i];
    if (target) {
      try {
        fs.unlinkSync(target.fullPath);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}

export function saveDiagnosticSnapshot(
  diagnosticsDir: string,
  requestId: string,
  snapshot: DiagnosticSnapshot,
  maxFiles = MAX_DIAGNOSTIC_FILES,
): string {
  fs.mkdirSync(diagnosticsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${stamp}-${safeSegment(requestId)}.json`;
  const filePath = path.join(diagnosticsDir, filename);
  fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  pruneOldDiagnostics(diagnosticsDir, maxFiles);
  return filePath;
}
