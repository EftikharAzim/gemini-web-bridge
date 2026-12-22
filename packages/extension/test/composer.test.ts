import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { extractComposerVerificationProbe, setComposerText } from "../src/composer.js";

describe("composer", () => {
  it("extracts the first non-empty line trimmed as the execCommand probe", () => {
    assert.equal(
      extractComposerVerificationProbe("## System Instructions\nYou are helpful."),
      "## System Instructions",
    );
    assert.equal(extractComposerVerificationProbe("<gwb_user>\nHi"), "<gwb_user>");
    assert.equal(extractComposerVerificationProbe("\r\n\r\n   Hello world!   \nSecond"), "Hello world!");
    assert.equal(extractComposerVerificationProbe("A".repeat(40)), "A".repeat(24));
    assert.equal(extractComposerVerificationProbe("   \n  "), "");
  });

  it("keeps execCommand insertion for multiline short-first-line prompts without overwriting innerHTML", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><div class="ql-editor" contenteditable="true"></div></body></html>`,
    );
    const doc = dom.window.document;
    const editor = doc.querySelector(".ql-editor")!;

    let execCalled = false;
    (doc as unknown as { execCommand: (cmd: string, showUi: boolean, value: string) => boolean }).execCommand = (
      cmd,
      _showUi,
      value,
    ) => {
      if (cmd !== "insertText") {
        return false;
      }
      execCalled = true;
      // Simulate Quill splitting newlines into <p> tags whose textContent omits "\n".
      editor.innerHTML = value
        .split("\n")
        .map((line) => `<p data-quill="1">${line}</p>`)
        .join("");
      return true;
    };

    setComposerText(editor, "## System Instructions\nFollow tool protocol.");
    assert.equal(execCalled, true);
    assert.equal(editor.querySelectorAll('p[data-quill="1"]').length, 2);
  });

  it("falls back to batched <p> DOM nodes and dispatches input/change when execCommand fails", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><div class="ql-editor" contenteditable="true"><p>old</p></div></body></html>`,
    );
    const doc = dom.window.document;
    const editor = doc.querySelector(".ql-editor")!;

    let sawInput = false;
    let sawChange = false;
    editor.addEventListener("input", () => {
      sawInput = true;
    });
    editor.addEventListener("change", () => {
      sawChange = true;
    });

    (doc as unknown as { execCommand: () => boolean }).execCommand = () => false;

    setComposerText(editor, "line 1\n\nline 3");
    const paragraphs = Array.from(editor.querySelectorAll("p"));
    assert.equal(paragraphs.length, 3);
    assert.equal(paragraphs[0]?.textContent, "line 1");
    assert.equal(paragraphs[1]?.querySelector("br") !== null, true);
    assert.equal(paragraphs[2]?.textContent, "line 3");
    assert.equal(sawInput, true);
    assert.equal(sawChange, true);
  });
});
