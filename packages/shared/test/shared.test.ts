import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BridgeError,
  ERROR_EXIT_CODE,
  ERROR_HTTP_STATUS,
  ERROR_REQUIRES_HUMAN_ACTION,
  ERROR_RETRYABLE,
  PROTOCOL_VERSION,
  chooseCodeFence,
  extractCodeOutput,
  formatBridgeError,
  formatPromptResult,
  inferCodeLanguage,
  isExtensionMessage,
  isThinkingLevel,
  markdownToPlainText,
  normalizeThinkingLevel,
  validatePromptRequest,
} from "../src/index.js";
import type { PromptResult } from "../src/index.js";
import {
  clearSessions,
  composePromptWithContext,
  deleteSession,
  getSession,
  listSessions,
   loadSessions,
  readFileAttachment,
  readOrCreateToken,
  readToken,
  resolveBridgeHome,
  resolveServerUrl,
  resolveSessionsPath,
  upsertSession,
} from "../src/node.js";

describe("shared errors and serialization", () => {
  it("maps error codes including MODEL_NOT_FOUND to distinct HTTP and exit codes", () => {
    const err = new BridgeError("AUTH_REQUIRED", "Signed out");
    assert.equal(err.httpStatus, ERROR_HTTP_STATUS.AUTH_REQUIRED);
    assert.equal(err.httpStatus, 401);
    assert.equal(err.exitCode, ERROR_EXIT_CODE.AUTH_REQUIRED);
    assert.equal(err.exitCode, 4);

    const modelErr = new BridgeError("MODEL_NOT_FOUND", "Unknown model");
    assert.equal(modelErr.httpStatus, 400);
    assert.equal(modelErr.exitCode, 13);
    assert.ok(modelErr.hint.includes("gemini-web models"));

    const roundTripped = BridgeError.fromSerialized(err.toJSON());
    assert.equal(roundTripped.code, "AUTH_REQUIRED");
    assert.equal(roundTripped.message, "Signed out");
    assert.equal(roundTripped.retryable, false);
    assert.equal(roundTripped.requiresHumanAction, true);
    assert.ok(roundTripped.hint.includes("sign in"));

    assert.equal(ERROR_RETRYABLE.RATE_LIMITED, true);
    assert.equal(ERROR_RETRYABLE.AUTH_REQUIRED, false);
    assert.equal(ERROR_RETRYABLE.CHALLENGE_REQUIRED, false);
    assert.equal(ERROR_RETRYABLE.SELECTOR_BROKEN, false);
    assert.equal(ERROR_REQUIRES_HUMAN_ACTION.CHALLENGE_REQUIRED, true);
    assert.equal(ERROR_REQUIRES_HUMAN_ACTION.FIRST_TOKEN_TIMEOUT, false);

    const rateErr = new BridgeError("RATE_LIMITED", "Too fast").toJSON();
    assert.equal(rateErr.retryable, true);
    assert.equal(rateErr.requiresHumanAction, false);
  });

  it("formats errors in markdown/text and json", () => {
    const serialized = new BridgeError("SELECTOR_BROKEN", "Missing composer", {
      diagnosticPath: "C:\\diag\\snap.json",
    }).toJSON();

    const textOut = formatBridgeError(serialized, "markdown");
    assert.ok(textOut.includes("SELECTOR_BROKEN"));
    assert.ok(textOut.includes("Missing composer"));
    assert.ok(textOut.includes("C:\\diag\\snap.json"));

    const jsonOut = JSON.parse(formatBridgeError(serialized, "json"));
    assert.equal(jsonOut.error.code, "SELECTOR_BROKEN");
    assert.equal(jsonOut.error.diagnosticPath, "C:\\diag\\snap.json");
  });
});

describe("validatePromptRequest", () => {
  it("applies defaults and validates model, thinkingLevel, and stream fields", () => {
    const res = validatePromptRequest({
      prompt: "Hello Gemini",
      model: "  Pro  ",
      thinkingLevel: " High ",
      stream: true,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.mode, "new");
      assert.equal(res.value.model, "Pro");
      assert.equal(res.value.thinkingLevel, "high");
      assert.equal(res.value.stream, true);
      assert.equal(res.value.firstTokenTimeoutMs, 30_000);
      assert.equal(res.value.totalTimeoutMs, 180_000);
      assert.equal(res.value.settleMs, 700);
    }

    assert.equal(isThinkingLevel("low"), true);
    assert.equal(isThinkingLevel("turbo"), false);
    assert.equal(normalizeThinkingLevel(" Medium "), "medium");
    assert.equal(normalizeThinkingLevel("ultra"), null);
    assert.equal(validatePromptRequest({ prompt: "hi", model: "   " }).ok, false);
    assert.equal(validatePromptRequest({ prompt: "hi", thinkingLevel: "turbo" }).ok, false);
    assert.equal(validatePromptRequest({ prompt: "hi", stream: "yes" }).ok, false);
  });

  it("infers reuse mode when conversationId is provided", () => {
    const res = validatePromptRequest({
      prompt: "Follow up",
      mode: "new",
      conversationId: "abc123_def-456",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.mode, "reuse");
      assert.equal(res.value.conversationId, "abc123_def-456");
    }
  });

  it("rejects empty prompt, bad conversationId, and inverted timeouts", () => {
    assert.equal(validatePromptRequest({ prompt: "   " }).ok, false);
    assert.equal(validatePromptRequest({ prompt: "hi", conversationId: "../etc/passwd" }).ok, false);
    assert.equal(
      validatePromptRequest({
        prompt: "hi",
        firstTokenTimeoutMs: 50_000,
        totalTimeoutMs: 10_000,
      }).ok,
      false,
    );
  });
});

describe("formatters and code helpers", () => {
  it("converts markdown to clean plain text while preserving code bodies", () => {
    const md = [
      "# Heading",
      "",
      "Some **bold** and *italic* text with `inline_code()` and a [link](https://example.com).",
      "",
      "- first item",
      "- second item",
      "",
      "```ts",
      "const x = 1;",
      "console.log(x);",
      "```",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| a | 1 |",
    ].join("\n");

    const plain = markdownToPlainText(md);
    assert.ok(plain.includes("Heading"));
    assert.ok(!plain.includes("# Heading"));
    assert.ok(plain.includes("Some bold and italic text with inline_code() and a link (https://example.com)."));
    assert.ok(plain.includes("const x = 1;"));
    assert.ok(!plain.includes("```"));
    assert.ok(plain.includes("Name\tValue"));
    assert.ok(plain.includes("a\t1"));
  });

  it("formats PromptResult and extracts code blocks by index", () => {
    const sample: PromptResult = {
      requestId: "req-1",
      markdown: "**Hello**",
      text: "Hello",
      codeBlocks: [
        { language: "js", code: "const a = 1;" },
        { language: "py", code: "print(2)" },
      ],
      conversationId: "conv-1",
      mode: "new",
      timing: { queueWaitMs: 5, firstTokenMs: 100, generationMs: 500, totalMs: 505 },
    };

    assert.equal(formatPromptResult(sample, "markdown"), "**Hello**");
    assert.equal(formatPromptResult(sample, "text"), "Hello");
    assert.deepEqual(JSON.parse(formatPromptResult(sample, "json")), sample);
    assert.equal(extractCodeOutput(sample), "const a = 1;\n\nprint(2)");
    assert.equal(extractCodeOutput(sample, 1), "const a = 1;");
    assert.equal(extractCodeOutput(sample, 2), "print(2)");
    assert.throws(() => extractCodeOutput(sample, 3), /out of range/);
    assert.throws(() => extractCodeOutput({ ...sample, codeBlocks: [] }), /code blocks/);
    assert.equal(chooseCodeFence("plain"), "```");
    assert.equal(chooseCodeFence("has ```fence```"), "````");
    assert.equal(inferCodeLanguage("src/index.ts"), "typescript");
    assert.equal(inferCodeLanguage("Dockerfile"), "dockerfile");
  });

  it("preserves nested backticks and markdown symbols inside multi-backtick inline code spans", () => {
    const plain = markdownToPlainText("Use `` echo `**hi**` `` and `foo``bar` literally.");
    assert.equal(plain, "Use echo `**hi**` and foo``bar literally.");
  });

  it("rejects structurally incomplete extension result payloads in isExtensionMessage", () => {
    assert.equal(
      isExtensionMessage({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token: "abc",
        extensionVersion: "0.1.0",
      }),
      true,
    );
    assert.equal(
      isExtensionMessage({
        type: "prompt_result",
        payload: { requestId: "req-1" },
      }),
      false,
    );
    assert.equal(
      isExtensionMessage({
        type: "models_result",
        requestId: "req-1",
        result: {},
      }),
      false,
    );
    assert.equal(
      isExtensionMessage({
        type: "ui_check_result",
        requestId: "req-1",
        result: { ok: true },
      }),
      false,
    );
  });
});

describe("node token, context, and session helpers", () => {
  it("creates, persists, and reads token from isolated homeDir", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-shared-test-"));
    try {
      const env = {} as NodeJS.ProcessEnv;
      assert.equal(readToken({ homeDir: tmpDir, env }), null);

      const first = readOrCreateToken({ homeDir: tmpDir, env });
      assert.equal(first.created, true);
      assert.match(first.token, /^[0-9a-f]{64}$/);

      const second = readOrCreateToken({ homeDir: tmpDir, env });
      assert.equal(second.created, false);
      assert.equal(second.token, first.token);

      assert.equal(readToken({ homeDir: tmpDir, env }), first.token);
      assert.equal(resolveServerUrl("http://127.0.0.1:9999///", env), "http://127.0.0.1:9999");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads text file attachments, rejects binaries, and composes combined prompts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-ctx-test-"));
    try {
      const tsFile = path.join(tmpDir, "demo.ts");
      fs.writeFileSync(tsFile, "export const x = '```';\n", "utf8");
      const binFile = path.join(tmpDir, "blob.bin");
      fs.writeFileSync(binFile, Buffer.from([1, 2, 0, 3]));

      const attachment = readFileAttachment(tsFile);
      assert.equal(attachment.language, "typescript");
      assert.throws(() => readFileAttachment(binFile), /binary/);

      const combined = composePromptWithContext({
        instruction: "Review these",
        stdin: "diff --git a/x b/x\n+hello",
        files: [attachment],
      });
      assert.ok(combined.startsWith("Review these"));
      assert.ok(combined.includes("Input:\n```\ndiff --git"));
      assert.ok(combined.includes("````typescript\nexport const x = '```';\n````"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports named session CRUD with turn tracking", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-sess-test-"));
    try {
      const env = {} as NodeJS.ProcessEnv;
      assert.equal(getSession("work", { homeDir: tmpDir, env }), null);
      const s1 = upsertSession("work", { conversationId: "conv-1", model: "Pro" }, { homeDir: tmpDir, env });
      assert.equal(s1.turns, 1);
      const s2 = upsertSession("work", { conversationId: "conv-1" }, { homeDir: tmpDir, env });
      assert.equal(s2.turns, 2);
      assert.equal(s2.model, "Pro");
      upsertSession("study", { conversationId: "conv-2" }, { homeDir: tmpDir, env });
      assert.equal(listSessions({ homeDir: tmpDir, env }).length, 2);
      assert.equal(deleteSession("work", { homeDir: tmpDir, env }), true);
      assert.equal(deleteSession("missing", { homeDir: tmpDir, env }), false);
      assert.equal(clearSessions({ homeDir: tmpDir, env }), 1);
      assert.equal(listSessions({ homeDir: tmpDir, env }).length, 0);

      // Consistent home resolution with resolveBridgeHome and normalization of invalid thinkingLevel on disk.
      const customEnv = { USERPROFILE: "/divergent/profile", HOME: "/divergent/home" } as NodeJS.ProcessEnv;
      assert.equal(
        resolveSessionsPath(undefined, customEnv),
        path.join(resolveBridgeHome(customEnv), "sessions.json"),
      );

      fs.writeFileSync(
        path.join(tmpDir, "sessions.json"),
        JSON.stringify({
          corrupted: {
            name: "corrupted",
            conversationId: "conv-3",
            thinkingLevel: "invalid-level",
            turns: 1,
          },
        }),
        "utf8",
      );
      const loaded = loadSessions({ homeDir: tmpDir, env });
      assert.equal(loaded.corrupted?.thinkingLevel, null);

      // Atomic writes leave no stray temp/lock files behind and recover from stale lockfiles.
      const lockPath = `${resolveSessionsPath(tmpDir, env)}.lock`;
      fs.writeFileSync(lockPath, "", "utf8");
      const oldTime = new Date(Date.now() - 20_000);
      fs.utimesSync(lockPath, oldTime, oldTime);
      const recovered = upsertSession(
        "after-stale-lock",
        { conversationId: "conv-4", thinkingLevel: "medium" },
        { homeDir: tmpDir, env },
      );
      assert.equal(recovered.turns, 1);
      assert.equal(fs.existsSync(lockPath), false);
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"));
      assert.deepEqual(leftovers, []);

      // An unremovable stale lock (e.g. directory causing EPERM/EISDIR on unlinkSync) must time out cleanly.
      fs.mkdirSync(lockPath);
      fs.utimesSync(lockPath, oldTime, oldTime);
      assert.throws(
        () =>
          upsertSession(
            "blocked-lock",
            { conversationId: "conv-5" },
            { homeDir: tmpDir, env, lockWaitMs: 120, lockStaleMs: 10 },
          ),
        (err: unknown) => err instanceof BridgeError && err.message.includes("Timed out acquiring session store lock"),
      );
      fs.rmdirSync(lockPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
