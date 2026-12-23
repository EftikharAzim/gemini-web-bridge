import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BridgeError } from "@gemini-web-bridge/shared";
import { JSDOM } from "jsdom";
import {
  captureDiagnosticSnapshot,
  checkSelectors,
  queryModelSwitcher,
} from "../src/selectors.js";
import {
  configureModelAndThinking,
  listAvailableModels,
  readCurrentModelLabel,
  selectModel,
} from "../src/models.js";

function createModelDom(
  current = "Neon",
  options: {
    initialThinking?: "low" | "medium" | "high";
    closeOnModelClick?: boolean;
    includeThinking?: boolean;
    disableHigh?: boolean;
  } = {},
) {
  const includeThinking = options.includeThinking ?? true;
  let activeModel = current;
  let activeThinking: "low" | "medium" | "high" = options.initialThinking ?? "medium";
  const clickedModels: string[] = [];
  const clickedThinking: string[] = [];

  const dom = new JSDOM(`
    <!doctype html>
    <html>
      <body>
        <bard-mode-switcher>
          <button data-test-id="bard-mode-menu-button" aria-haspopup="menu">
            <span class="label">${activeModel}</span>
            <mat-icon>keyboard_arrow_down</mat-icon>
          </button>
        </bard-mode-switcher>
      </body>
    </html>
  `);

  const doc = dom.window.document;
  const switcher = doc.querySelector('button[data-test-id="bard-mode-menu-button"]') as HTMLButtonElement;

  const renderMenu = () => {
    doc.querySelector(".cdk-overlay-pane")?.remove();
    const overlay = doc.createElement("div");
    overlay.className = "cdk-overlay-pane";
    overlay.innerHTML = `
      <div role="menu" data-test-id="bard-mode-menu">
        <button role="menuitem">
          <div>
            <span>Auto</span>
            <span>Adapts to your needs</span>
          </div>
          <mat-icon style="opacity: 0">check</mat-icon>
        </button>
        <button role="menuitem">
          <div>
            <span>Everyday help</span>
            <span>Helium</span>
            <span class="badge-new">New</span>
          </div>
          <mat-icon style="display: none">check</mat-icon>
        </button>
        <button role="menuitem">
          <div>
            <span>Deeper analysis</span>
            <span>Neon</span>
          </div>
          <mat-icon style="opacity: ${activeModel === "Neon" ? "1" : "0"}">check</mat-icon>
        </button>
        <button role="menuitem">
          <div>
            <span>Code and complex work</span>
            <span>Carbon</span>
          </div>
          <mat-icon style="opacity: ${activeModel === "Carbon" ? "1" : "0"}">check</mat-icon>
        </button>
        <button role="menuitem" disabled>
          <div>
            <span>Unavailable on plan</span>
            <span>Deep Think</span>
          </div>
        </button>
        ${
          includeThinking
            ? `
          <mat-button-toggle-group role="radiogroup" aria-label="Thinking level">
            <mat-button-toggle class="${activeThinking === "low" ? "mat-button-toggle-checked" : ""}">
              <button type="button" aria-pressed="${activeThinking === "low"}">Low</button>
            </mat-button-toggle>
            <mat-button-toggle class="${activeThinking === "medium" ? "mat-button-toggle-checked" : ""}">
              <button type="button" aria-pressed="${activeThinking === "medium"}">Medium</button>
            </mat-button-toggle>
            <mat-button-toggle class="${activeThinking === "high" ? "mat-button-toggle-checked" : ""}" ${options.disableHigh ? "disabled" : ""}>
              <button type="button" aria-pressed="${activeThinking === "high"}" ${options.disableHigh ? "disabled" : ""}>High</button>
            </mat-button-toggle>
          </mat-button-toggle-group>
        `
            : ""
        }
      </div>
    `;

    for (const item of overlay.querySelectorAll('[role="menuitem"]')) {
      item.addEventListener("click", () => {
        const text = (item.textContent ?? "");
        const matched = ["Auto", "Helium", "Neon", "Carbon", "Deep Think"].find((name) =>
          text.includes(name),
        );
        if (matched) {
          clickedModels.push(matched);
          activeModel = matched;
          switcher.querySelector(".label")!.textContent = matched;
        }
        if (options.closeOnModelClick) {
          overlay.remove();
        } else {
          renderMenu();
        }
      });
    }

    for (const btn of overlay.querySelectorAll("mat-button-toggle button")) {
      btn.addEventListener("click", () => {
        const level = (btn.textContent ?? "").trim().toLowerCase() as "low" | "medium" | "high";
        clickedThinking.push(level);
        activeThinking = level;
        overlay.remove();
      });
    }

    doc.body.appendChild(overlay);
  };

  switcher.addEventListener("click", () => {
    if (!doc.querySelector(".cdk-overlay-pane")) {
      renderMenu();
    }
  });

  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      doc.querySelector(".cdk-overlay-pane")?.remove();
    }
  });

  return { doc, clickedModels, clickedThinking };
}

describe("models and thinking level picker", () => {
  it("reads current model label excluding icon glyph text", () => {
    const { doc } = createModelDom("Neon");
    assert.equal(readCurrentModelLabel(doc), "Neon");
  });

  it("cleanly parses subtitle-first Gemini rows, strips New badges, marks only one selected, and lists thinking levels", async () => {
    const { doc } = createModelDom("Neon", { initialThinking: "medium" });
    const result = await listAvailableModels(doc, { timeoutMs: 500, pollMs: 10 });

    assert.equal(result.currentModel, "Neon");
    assert.deepEqual(
      result.models.map((m) => ({
        name: m.name,
        description: m.description,
        selected: m.selected,
        disabled: m.disabled,
      })),
      [
        { name: "Auto", description: "Adapts to your needs", selected: false, disabled: false },
        { name: "Helium", description: "Everyday help", selected: false, disabled: false },
        { name: "Neon", description: "Deeper analysis", selected: true, disabled: false },
        { name: "Carbon", description: "Code and complex work", selected: false, disabled: false },
        { name: "Deep Think", description: "Unavailable on plan", selected: false, disabled: true },
      ],
    );
    assert.equal(result.currentThinkingLevel, "medium");
    assert.deepEqual(
      result.thinkingLevels?.map((t) => ({ level: t.level, selected: t.selected })),
      [
        { level: "low", selected: false },
        { level: "medium", selected: true },
        { level: "high", selected: false },
      ],
    );
    assert.equal(doc.querySelector(".cdk-overlay-pane"), null);
  });

  it("switches to Auto even with hidden check icons, and configures model + thinking across menu reopen", async () => {
    const { doc, clickedModels, clickedThinking } = createModelDom("Neon", {
      initialThinking: "low",
      closeOnModelClick: true,
    });

    const autoSelected = await selectModel(doc, "Auto", { timeoutMs: 500, pollMs: 10 });
    assert.equal(autoSelected, "Auto");
    assert.deepEqual(clickedModels, ["Auto"]);

    const configured = await configureModelAndThinking(
      doc,
      { model: "Carbon", thinkingLevel: "high" },
      { timeoutMs: 500, pollMs: 10 },
    );
    assert.equal(configured.model, "Carbon");
    assert.equal(configured.thinkingLevel, "high");
    assert.deepEqual(clickedModels, ["Auto", "Carbon"]);
    assert.deepEqual(clickedThinking, ["high"]);
  });

  it("supports thinking-only selection and surfaces clear errors for disabled or missing thinking controls", async () => {
    const { doc, clickedModels, clickedThinking } = createModelDom("Neon", {
      initialThinking: "low",
      disableHigh: true,
    });

    const changed = await configureModelAndThinking(
      doc,
      { thinkingLevel: "medium" },
      { timeoutMs: 500, pollMs: 10 },
    );
    assert.equal(changed.thinkingLevel, "medium");
    assert.deepEqual(clickedModels, []);
    assert.deepEqual(clickedThinking, ["medium"]);

    await assert.rejects(
      configureModelAndThinking(doc, { thinkingLevel: "high" }, { timeoutMs: 500, pollMs: 10 }),
      (err: unknown) => err instanceof BridgeError && err.code === "INVALID_REQUEST",
    );

    const noThinking = createModelDom("Neon", { includeThinking: false });
    await assert.rejects(
      configureModelAndThinking(
        noThinking.doc,
        { thinkingLevel: "high" },
        { timeoutMs: 500, pollMs: 10 },
      ),
      (err: unknown) => err instanceof BridgeError && err.code === "SELECTOR_BROKEN",
    );
  });

  it("throws MODEL_NOT_FOUND for disabled or missing model and SELECTOR_BROKEN when switcher is absent", async () => {
    const { doc } = createModelDom("Neon");
    await assert.rejects(
      selectModel(doc, "Deep Think", { timeoutMs: 500, pollMs: 10 }),
      (err: unknown) => err instanceof BridgeError && err.code === "MODEL_NOT_FOUND",
    );
    await assert.rejects(
      selectModel(doc, "nonexistent", { timeoutMs: 500, pollMs: 10 }),
      (err: unknown) => err instanceof BridgeError && err.code === "MODEL_NOT_FOUND",
    );

    const empty = new JSDOM("<!doctype html><html><body></body></html>");
    await assert.rejects(
      listAvailableModels(empty.window.document, { timeoutMs: 200, pollMs: 10 }),
      (err: unknown) => err instanceof BridgeError && err.code === "SELECTOR_BROKEN",
    );
  });

  it("preserves button label with Angular mat-badge classes, ignores unrelated [role=menu] & empty tooltip pane, and prioritizes overlay HTML in diagnostics", async () => {
    const dom = new JSDOM(`
      <!doctype html>
      <html>
        <body>
          <main class="with-pill-ui">
            <div role="menu" id="unrelated-nav-menu"><button>Sidebar item</button></div>
            <p>${"x".repeat(50_000)}</p>
            <bard-mode-switcher>
              <button data-test-id="bard-mode-menu-button" class="mat-badge with-pill-ui label-and-badge" aria-haspopup="menu">
                <span class="label-and-badge"><span>Neon</span></span>
                <mat-icon>keyboard_arrow_down</mat-icon>
              </button>
            </bard-mode-switcher>
          </main>
          <div class="cdk-overlay-container">
            <div class="cdk-overlay-pane" id="empty-tooltip"></div>
          </div>
        </body>
      </html>
    `);

    const doc = dom.window.document;
    assert.equal(readCurrentModelLabel(doc), "Neon");

    const switcher = doc.querySelector('button[data-test-id="bard-mode-menu-button"]') as HTMLButtonElement;
    let switcherClicked = false;
    switcher.addEventListener("click", () => {
      switcherClicked = true;
      const pane = doc.createElement("div");
      pane.className = "cdk-overlay-pane";
      pane.innerHTML = `
        <div role="menu" data-test-id="real-menu">
          <button role="menuitem"><span>Auto</span><span>Adapts to your needs</span><mat-icon style="opacity: 0">check</mat-icon></button>
          <button role="menuitem"><span>Deeper analysis</span><span>Neon</span><mat-icon style="opacity: 1">check</mat-icon></button>
        </div>
      `;
      doc.querySelector(".cdk-overlay-container")!.appendChild(pane);
    });

    const result = await listAvailableModels(doc, { timeoutMs: 500, pollMs: 10 });
    assert.equal(switcherClicked, true);
    assert.equal(result.currentModel, "Neon");
    assert.deepEqual(
      result.models.map((m) => ({ name: m.name, selected: m.selected })),
      [
        { name: "Auto", selected: false },
        { name: "Neon", selected: true },
      ],
    );

    // Confirm overlay HTML appears at the very top of diagnostics even when <main> exceeds 48 KB.
    const pane = doc.createElement("div");
    pane.className = "cdk-overlay-pane";
    pane.innerHTML = `<div data-test-id="overlay-marker">Thinking Menu</div>`;
    doc.querySelector(".cdk-overlay-container")!.appendChild(pane);

    const snapshot = captureDiagnosticSnapshot(doc, "https://gemini.google.com/app", "menu-test");
    assert.ok(snapshot.htmlExcerpt.startsWith("<!-- model-menu-context -->"));
    assert.ok(snapshot.htmlExcerpt.includes("overlay-marker"));
  });

  it("supports lr26 gem-popover + aria-controls with sibling thinking bar and zero .cdk-overlay-pane", async () => {
    const dom = new JSDOM(`
      <!doctype html>
      <html>
        <body>
          <main>
            <div class="sidebar-bloat">${"s".repeat(52_000)}</div>
            <div role="menu" id="unrelated-menu"><button role="menuitem">Unrelated</button></div>
            <div class="input-switcher-wrap">
              <button data-test-id="bard-mode-menu-button" aria-haspopup="menu" aria-expanded="false">
                <span>Auto</span>
                <mat-icon>keyboard_arrow_down</mat-icon>
              </button>
              <gem-popover id="mode-popover"></gem-popover>
            </div>
          </main>
        </body>
      </html>
    `);

    const doc = dom.window.document;
    const switcher = doc.querySelector('button[data-test-id="bard-mode-menu-button"]') as HTMLButtonElement;
    const popover = doc.getElementById("mode-popover")!;
    let current = "Auto";
    let thinking = "medium";

    const renderPopover = () => {
      switcher.setAttribute("aria-expanded", "true");
      switcher.setAttribute("aria-controls", "mode-popover");
      popover.innerHTML = `
        <div role="menu">
          <button role="menuitem"><span>Auto</span><span>Adapts to your needs</span></button>
          <button role="menuitem"><span>Everyday help</span><span>Helium</span></button>
          <button role="menuitem"><span>Deeper analysis</span><span>Neon</span></button>
          <button role="menuitem"><span>Code and complex work</span><span>Carbon</span></button>
        </div>
        <div role="radiogroup" aria-label="Thinking level" data-test-id="thinking-bar">
          <button role="radio" aria-checked="${thinking === "low"}">Low</button>
          <button role="radio" aria-checked="${thinking === "medium"}">Medium</button>
          <button role="radio" aria-checked="${thinking === "high"}">High</button>
        </div>
      `;
      for (const item of popover.querySelectorAll('[role="menuitem"]')) {
        item.addEventListener("click", () => {
          const text = item.textContent ?? "";
          const match = ["Auto", "Helium", "Neon", "Carbon"].find((m) => text.includes(m));
          if (match) {
            current = match;
            switcher.querySelector("span")!.textContent = match;
          }
          popover.innerHTML = "";
          switcher.setAttribute("aria-expanded", "false");
        });
      }
      for (const btn of popover.querySelectorAll('[role="radio"]')) {
        btn.addEventListener("click", () => {
          thinking = (btn.textContent ?? "").trim().toLowerCase();
          popover.innerHTML = "";
          switcher.setAttribute("aria-expanded", "false");
        });
      }
    };

    switcher.addEventListener("click", () => {
      if (switcher.getAttribute("aria-expanded") === "true") {
        popover.innerHTML = "";
        switcher.setAttribute("aria-expanded", "false");
      } else {
        renderPopover();
      }
    });

    const listed = await listAvailableModels(doc, { timeoutMs: 500, pollMs: 10 });
    assert.equal(listed.currentModel, "Auto");
    assert.deepEqual(
      listed.models.map((m) => m.name),
      ["Auto", "Helium", "Neon", "Carbon"],
    );
    assert.equal(listed.currentThinkingLevel, "medium");
    assert.deepEqual(
      listed.thinkingLevels?.map((t) => t.level),
      ["low", "medium", "high"],
    );
    assert.equal(switcher.getAttribute("aria-expanded"), "false");

    const configured = await configureModelAndThinking(
      doc,
      { model: "Neon", thinkingLevel: "high" },
      { timeoutMs: 500, pollMs: 10 },
    );
    assert.equal(configured.model, "Neon");
    assert.equal(configured.thinkingLevel, "high");
    assert.equal(current, "Neon");
    assert.equal(thinking, "high");

    // Verify diagnostic snapshot puts switcher + popover context at the very top despite 52 KB sidebar.
    renderPopover();
    const snap = captureDiagnosticSnapshot(doc, "https://gemini.google.com/app", "popover-test");
    assert.ok(snap.htmlExcerpt.startsWith("<!-- model-menu-context -->"));
    assert.ok(snap.htmlExcerpt.includes("thinking-bar"));
  });

  it("handles live gem-menu HTML, delayed switcher hydration, upsell lock disabled state, and nested thinking submenu", async () => {
    const dom = new JSDOM(`<!doctype html><html><body><div id="mount"></div><div class="cdk-overlay-container"></div></body></html>`);
    const doc = dom.window.document;
    const mount = doc.getElementById("mount")!;
    const overlayContainer = doc.querySelector(".cdk-overlay-container")!;

    let activeModel = "Auto";
    let activeThinking: "low" | "medium" | "high" = "medium";

    const mountSwitcher = () => {
      const btn = doc.createElement("button");
      btn.setAttribute("data-test-id", "bard-mode-menu-button");
      btn.setAttribute("aria-haspopup", "true");
      btn.setAttribute("aria-expanded", "false");
      btn.innerHTML = `<div data-test-id="logo-pill-label-container"><span class="picker-primary-text">${activeModel}</span><gem-icon><mat-icon fonticon="keyboard_arrow_down">keyboard_arrow_down</mat-icon></gem-icon></div>`;

      const openMenu = () => {
        overlayContainer.innerHTML = "";
        btn.setAttribute("aria-expanded", "true");
        btn.setAttribute("aria-controls", "ng-menu-live-1");
        const pane = doc.createElement("div");
        pane.className = "cdk-overlay-pane";
        pane.innerHTML = `
          <gem-menu role="menu" data-test-id="gem-mode-menu" id="ng-menu-live-1">
            <gem-menu-item role="menuitemradio" data-mode-id="8c46e95b1a07cecc" data-test-id="bard-mode-option-8c46e95b1a07cecc" aria-checked="${activeModel === "Auto"}" class="${activeModel === "Auto" ? "selected active" : ""}">
              <gem-menu-item-content>
                <div class="leading-container">${activeModel === "Auto" ? '<mat-icon fonticon="check">check</mat-icon>' : ""}</div>
                <div class="label-container"><span class="label">Auto</span><div class="sublabel">Adapts to your needs</div></div>
              </gem-menu-item-content>
            </gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="56fdd199312815e2" data-test-id="bard-mode-option-56fdd199312815e2" aria-checked="${activeModel === "Helium"}">
              <gem-menu-item-content>
                <div class="label-container"><span class="label">Everyday help</span><div class="sublabel">Helium</div></div>
                <div class="trailing-container"><div class="badge trailing-badge">New</div></div>
              </gem-menu-item-content>
            </gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="e6fa609c3fa255c0" data-test-id="bard-mode-option-e6fa609c3fa255c0" aria-checked="${activeModel === "Neon"}">
              <gem-menu-item-content>
                <div class="label-container"><span class="label">Deeper analysis</span><div class="sublabel">Neon</div></div>
              </gem-menu-item-content>
            </gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="upsell_MODE_CATEGORY_ULTRA" data-test-id="bard-mode-option-upsell_MODE_CATEGORY_ULTRA" aria-disabled="false" aria-checked="false">
              <gem-menu-item-content>
                <div class="leading-container"><mat-icon fonticon="lock">lock</mat-icon></div>
                <div class="label-container"><span class="label">Code and complex work</span><div class="sublabel">Carbon</div></div>
              </gem-menu-item-content>
            </gem-menu-item>
            ${
              activeModel === "Neon"
                ? `<gem-menu-item role="menuitem" id="thinking-trigger" aria-haspopup="menu"><span>Thinking level</span></gem-menu-item>`
                : ""
            }
          </gem-menu>
        `;

        for (const item of pane.querySelectorAll('gem-menu-item[data-test-id^="bard-mode-option"]')) {
          item.addEventListener("click", () => {
            const text = item.textContent ?? "";
            const next = ["Auto", "Helium", "Neon", "Carbon"].find((m) => text.includes(m));
            if (next && next !== "Carbon") {
              activeModel = next;
              btn.querySelector(".picker-primary-text")!.textContent = next;
            }
            overlayContainer.innerHTML = "";
            btn.setAttribute("aria-expanded", "false");
          });
        }

        const thinkingTrigger = pane.querySelector("#thinking-trigger");
        thinkingTrigger?.addEventListener("click", () => {
          thinkingTrigger.setAttribute("aria-controls", "thinking-submenu");
          const subPane = doc.createElement("div");
          subPane.className = "cdk-overlay-pane";
          subPane.innerHTML = `
            <gem-menu role="menu" id="thinking-submenu">
              <gem-menu-item role="menuitemradio" aria-checked="${activeThinking === "low"}"><span>Low</span></gem-menu-item>
              <gem-menu-item role="menuitemradio" aria-checked="${activeThinking === "medium"}"><span>Medium</span></gem-menu-item>
              <gem-menu-item role="menuitemradio" aria-checked="${activeThinking === "high"}"><span>High</span></gem-menu-item>
            </gem-menu>
          `;
          for (const opt of subPane.querySelectorAll('gem-menu-item[role="menuitemradio"]')) {
            opt.addEventListener("click", () => {
              activeThinking = (opt.textContent ?? "").trim().toLowerCase() as "low" | "medium" | "high";
              overlayContainer.innerHTML = "";
              btn.setAttribute("aria-expanded", "false");
            });
          }
          overlayContainer.appendChild(subPane);
        });

        overlayContainer.appendChild(pane);
      };

      btn.addEventListener("click", () => {
        if (btn.getAttribute("aria-expanded") === "true") {
          overlayContainer.innerHTML = "";
          btn.setAttribute("aria-expanded", "false");
        } else {
          openMenu();
        }
      });

      mount.appendChild(btn);
    };

    // Simulate delayed Angular hydration right after SPA New chat.
    setTimeout(mountSwitcher, 80);

    const configured = await configureModelAndThinking(
      doc,
      { model: "Neon", thinkingLevel: "high" },
      { timeoutMs: 1_000, pollMs: 15 },
    );
    assert.equal(configured.model, "Neon");
    assert.equal(configured.thinkingLevel, "high");
    assert.equal(activeModel, "Neon");
    assert.equal(activeThinking, "high");

    const listed = await listAvailableModels(doc, { timeoutMs: 1_000, pollMs: 15 });
    const carbon = listed.models.find((m) => m.name === "Carbon");
    assert.equal(carbon?.disabled, true);
    assert.equal(listed.currentThinkingLevel, "high");

    await assert.rejects(
      selectModel(doc, "Carbon", { timeoutMs: 1_000, pollMs: 15 }),
      (err: unknown) => err instanceof BridgeError && err.code === "MODEL_NOT_FOUND",
    );

    // Simulate live Gemini switcher showing compound "Neon High" label when Neon + High is active.
    const switcherBtn = doc.querySelector('button[data-test-id="bard-mode-menu-button"]')!;
    switcherBtn.querySelector(".picker-primary-text")!.textContent = "Neon High";
    let neonModelClicks = 0;
    const observer = new dom.window.MutationObserver(() => {
      for (const item of doc.querySelectorAll('gem-menu-item[data-mode-id="e6fa609c3fa255c0"]')) {
        if (!(item as HTMLElement).dataset.counted) {
          (item as HTMLElement).dataset.counted = "1";
          item.addEventListener("click", () => {
            neonModelClicks += 1;
          });
        }
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true });

    const fastNoop = await selectModel(doc, "Neon", { timeoutMs: 400, pollMs: 15 });
    assert.equal(fastNoop, "Neon High");
    assert.equal(neonModelClicks, 0);

    const switchedThinking = await configureModelAndThinking(
      doc,
      { model: "Neon", thinkingLevel: "low" },
      { timeoutMs: 400, pollMs: 15 },
    );
    observer.disconnect();
    assert.equal(switchedThinking.thinkingLevel, "low");
    assert.equal(neonModelClicks, 0);
  });

  it("ignores sidebar action menus matching 'mode' and preserves input-area HTML in diagnostics", async () => {
    const hugeSidebarItems = Array.from(
      { length: 220 },
      (_, idx) => `<a href="/app/item-${idx}">${"Sidebar conversation entry ".repeat(10)}${idx}</a>`,
    ).join("");
    const dom = new JSDOM(`
      <!doctype html>
      <html>
        <body>
          <main class="chat-app">
            <side-navigation-v2>
              <bard-sidenav>
                <gem-icon-button data-test-id="actions-menu-button">
                  <button aria-label="More options for SQLite WAL Mode" aria-haspopup="menu">More</button>
                </gem-icon-button>
                ${hugeSidebarItems}
              </bard-sidenav>
            </side-navigation-v2>
            <input-area-v2>
              <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
              <span data-test-id="live-toolbar-marker">toolbar-visible</span>
            </input-area-v2>
          </main>
        </body>
      </html>
    `);
    const doc = dom.window.document;

    assert.equal(queryModelSwitcher(doc, true), null);
    const selectorChecks = checkSelectors(doc);
    const switcherCheck = selectorChecks.find((s) => s.key === "modelSwitcherButton");
    assert.equal(switcherCheck?.matched, false);
    assert.equal(switcherCheck?.count, 0);

    await assert.rejects(
      listAvailableModels(doc, { timeoutMs: 120, pollMs: 20 }),
      (err: unknown) => err instanceof BridgeError && err.code === "SELECTOR_BROKEN",
    );

    const snap = captureDiagnosticSnapshot(doc, "https://gemini.google.com/app", "sidebar-regression");
    assert.ok(snap.htmlExcerpt.includes("toolbar-visible"));
    assert.ok(!snap.htmlExcerpt.includes("Sidebar conversation entry"));
  });

  it("redacts contenteditable drafts in diagnostic snapshots while leaving contenteditable=false intact", () => {
    const dom = new JSDOM(`
      <!doctype html>
      <html>
        <body>
          <main>
            <input-area-v2>
              <rich-textarea>
                <div class="ql-editor" contenteditable="true"><p>SECRET_DRAFT_PROMPT_XYZ</p></div>
              </rich-textarea>
              <div contenteditable="false">PUBLIC_LABEL_KEEP</div>
            </input-area-v2>
          </main>
        </body>
      </html>
    `);
    const snap = captureDiagnosticSnapshot(
      dom.window.document,
      "https://gemini.google.com/app",
      "redact-draft-test",
    );
    assert.ok(!snap.htmlExcerpt.includes("SECRET_DRAFT_PROMPT_XYZ"));
    assert.ok(snap.htmlExcerpt.includes('contenteditable="true">[redacted]</div>'));
    assert.ok(snap.htmlExcerpt.includes("PUBLIC_LABEL_KEEP"));
  });
});
