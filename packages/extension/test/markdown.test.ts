import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { extractMarkdownFromElement } from "../src/markdown.js";
import { parseConversationIdFromUrl } from "../src/selectors.js";

function parse(html: string): Element {
  const dom = new JSDOM(`<div id="root">${html}</div>`);
  return dom.window.document.getElementById("root")!;
}

describe("extractMarkdownFromElement", () => {
  it("extracts headings, formatting, links, blockquotes, and nested lists", () => {
    const root = parse(`
      <h2>Overview</h2>
      <p>Use <strong>Raft</strong> with <em>leader</em> election and <code>term</code>. See <a href="https://raft.github.io">docs</a>.</p>
      <blockquote><p>Safety first.</p><p>Always.</p></blockquote>
      <ul>
        <li>Node A
          <ol start="3">
            <li>Step three</li>
            <li>Step four</li>
          </ol>
        </li>
        <li>Node B</li>
      </ul>
    `);

    const { markdown, codeBlocks } = extractMarkdownFromElement(root);
    assert.equal(codeBlocks.length, 0);
    assert.ok(markdown.includes("## Overview"));
    assert.ok(
      markdown.includes(
        "Use **Raft** with *leader* election and `term`. See [docs](https://raft.github.io).",
      ),
    );
    assert.ok(markdown.includes("> Safety first.\n>\n> Always."));
    assert.ok(markdown.includes("- Node A\n  3. Step three\n  4. Step four\n- Node B"));
  });

  it("extracts Gemini code-block components, strips header/Copy chrome, and chooses safe fences", () => {
    const root = parse(`
      <p>Example:</p>
      <code-block>
        <div class="code-block-decoration">
          <span>markdown</span>
          <button aria-label="Copy code"><mat-icon>content_copy</mat-icon>Copy</button>
        </div>
        <pre><code class="language-markdown">Here is a nested fence:
\`\`\`js
console.log("hi");
\`\`\`
</code></pre>
      </code-block>
      <message-actions><button>Copy response</button></message-actions>
    `);

    const { markdown, codeBlocks } = extractMarkdownFromElement(root);
    assert.equal(codeBlocks.length, 1);
    assert.equal(codeBlocks[0]?.language, "markdown");
    assert.ok(codeBlocks[0]?.code.includes("```js"));
    assert.ok(markdown.includes("````markdown\n"));
    assert.ok(markdown.endsWith("\n````"));
    assert.ok(!markdown.includes("Copy response"));
    assert.ok(!markdown.includes("content_copy"));
  });

  it("converts tables to GFM and preserves KaTeX annotations", () => {
    const root = parse(`
      <table>
        <thead><tr><th>Key</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td>A | B</td><td>Union</td></tr>
          <tr><td>C</td><td><code>val</code></td></tr>
        </tbody>
      </table>
      <p>Inline math: <span class="katex"><annotation encoding="application/x-tex">O(n \\log n)</annotation></span></p>
      <div class="katex-display"><span class="katex"><annotation encoding="application/x-tex">E = mc^2</annotation></span></div>
    `);

    const { markdown } = extractMarkdownFromElement(root);
    assert.ok(markdown.includes("| Key | Meaning |"));
    assert.ok(markdown.includes("| --- | --- |"));
    assert.ok(markdown.includes("| A \\| B | Union |"));
    assert.ok(markdown.includes("| C | `val` |"));
    assert.ok(markdown.includes("$O(n \\log n)$"));
    assert.ok(markdown.includes("$$\nE = mc^2\n$$"));
  });

  it("trims stray leading space left after stripped inline svg widgets without affecting nested lists", () => {
    const root = parse(`
      <p><svg><path d="M0 0"></path></svg> Where would you like to take this next?</p>
      <ul>
        <li>Parent
          <ul><li>Child</li></ul>
        </li>
      </ul>
    `);

    const { markdown } = extractMarkdownFromElement(root);
    assert.ok(markdown.startsWith("Where would you like to take this next?"));
    assert.ok(markdown.includes("- Parent\n  - Child"));
  });
});

describe("parseConversationIdFromUrl", () => {
  it("extracts IDs from /app/<id> and /u/<n>/app/<id>", () => {
    assert.equal(parseConversationIdFromUrl("https://gemini.google.com/app/9c31a7f2"), "9c31a7f2");
    assert.equal(parseConversationIdFromUrl("https://gemini.google.com/u/1/app/abc_123-xyz"), "abc_123-xyz");
    assert.equal(parseConversationIdFromUrl("https://gemini.google.com/app"), null);
    assert.equal(parseConversationIdFromUrl("https://accounts.google.com/app/123"), null);
  });
});
