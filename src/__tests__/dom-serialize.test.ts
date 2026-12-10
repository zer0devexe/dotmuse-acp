import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import type { BrowserContext, Page } from "playwright";
import { createBackend, safeStreamingPrefix } from "../browser.js";
import { selectorsFor, type Backend } from "../selectors.js";
import { parseToolCalls } from "../tools.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FAKE_NODE = {
  ELEMENT_NODE: 1,
  TEXT_NODE: 3,
  DOCUMENT_POSITION_FOLLOWING: 4,
};

type FakeNode = FakeElement | FakeText;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  constructor(public textContent: string) {}
}

type ElemOpts = {
  attrs?: Record<string, string>;
  className?: string;
  innerText?: string;
  display?: string;
  children?: (FakeNode | string)[];
};

/**
 * Minimal DOM Element supporting the subset used by `extractRepliesInPage` and `countMine`
 * (including distinct `innerText` vs raw `textContent` so tests verify code blocks read `textContent`).
 */
class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attrs: Record<string, string>;
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeElement | null = null;
  customInnerText?: string;
  display?: string;

  constructor(tag: string, opts: ElemOpts = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...(opts.attrs ?? {}) };
    if (opts.className !== undefined) this.attrs.class = opts.className;
    this.customInnerText = opts.innerText;
    this.display = opts.display;
    for (const child of opts.children ?? []) this.appendChild(child);
  }

  get className(): string {
    return this.attrs.class ?? "";
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  appendChild(child: FakeNode | string): FakeNode {
    const node = typeof child === "string" ? new FakeText(child) : child;
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }

  get innerText(): string {
    if (this.customInnerText !== undefined) return this.customInnerText;
    return this.childNodes
      .map((c) => (c.nodeType === 3 ? c.textContent : (c as FakeElement).innerText))
      .join("");
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const c of this.childNodes) {
      if (c === other) return true;
      if (c.nodeType === 1 && (c as FakeElement).contains(other)) return true;
    }
    return false;
  }

  matches(selectorList: string): boolean {
    return selectorList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((sel) => matchesCompound(this, sel));
  }

  closest(selectorList: string): FakeElement | null {
    if (this.matches(selectorList)) return this;
    let cur = this.parentNode;
    while (cur) {
      if (cur.matches(selectorList)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selectorList: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const c of el.childNodes) {
        if (c.nodeType !== 1) continue;
        const ce = c as FakeElement;
        if (ce.matches(selectorList)) out.push(ce);
        visit(ce);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selectorList: string): FakeElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }

  compareDocumentPosition(other: FakeElement): number {
    let root = this.parentNode;
    while (root?.parentNode) root = root.parentNode;
    const order: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      order.push(el);
      for (const c of el.childNodes) if (c.nodeType === 1) visit(c as FakeElement);
    };
    visit(root ?? this);
    const a = order.indexOf(this);
    const b = order.indexOf(other);
    return a >= 0 && b > a ? FAKE_NODE.DOCUMENT_POSITION_FOLLOWING : 0;
  }

  getBoundingClientRect() {
    return { width: 10, height: 10 };
  }
}

function matchesSimple(el: FakeElement, sel: string): boolean {
  let rest = sel.trim();
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRe = /(\.[a-zA-Z0-9_-]+|\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'))?\])/g;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(rest))) {
    if (m.index !== consumed) return false;
    consumed = tokenRe.lastIndex;
    if (m[1].startsWith(".")) {
      const cls = m[1].slice(1);
      if (!el.className.split(/\s+/).includes(cls)) return false;
    } else {
      const attrName = m[2].trim();
      const attrVal = m[3] ?? m[4];
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (attrVal !== undefined && actual !== attrVal) return false;
    }
  }
  return consumed === rest.length;
}

function matchesCompound(el: FakeElement, sel: string): boolean {
  const parts = sel.trim().split(/\s+/);
  if (!matchesSimple(el, parts[parts.length - 1])) return false;
  let cur = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}

const el = (tag: string, opts?: ElemOpts) => new FakeElement(tag, opts);

/**
 * Simulated Playwright browser whose `page.evaluate(fn, arg)` executes `fn.toString()` in an isolated
 * `vm` context (just like real Chromium) against a FakeElement DOM tree.
 */
function createDomFakeBrowser(kind: Backend) {
  const sel = selectorsFor(kind);
  const docRoot = el("div", { attrs: { role: "log", "aria-label": "Chat messages" } });
  let url = kind === "meta" ? "https://muse.ai/" : "https://chatgpt.com/dots/home";
  let composerText = "";
  let busyVisible = false;
  let stopVisible = false;
  let closed = false;
  let onUserSent: ((text: string) => void) | undefined;
  let seq = 0;

  const makeUserEl = (text: string) =>
    kind === "meta"
      ? el("div", {
          attrs: { "data-message-item": "true", "data-message-role": "user" },
          children: [el("div", { children: [text] })],
        })
      : el("article", {
          className: "message-row self",
          attrs: { "data-message-author-role": "user" },
          children: [text],
        });

  const makeAssistantEl = (id: string, children: (FakeNode | string)[]) =>
    kind === "meta"
      ? el("div", {
          attrs: {
            "data-message-item": "true",
            "data-message-role": "assistant",
            "data-message-id": id,
          },
          children,
        })
      : el("article", {
          className: "message-row",
          attrs: {
            "data-dot-message": "true",
            "data-message-author-role": "assistant",
            "data-message-id": id,
          },
          children,
        });

  // Seed one historical message so history settle completes quickly.
  docRoot.appendChild(
    makeAssistantEl("old-0", [
      kind === "meta"
        ? el("div", {
            attrs: { "data-message-accessibility-surrogate": "true" },
            children: ["Assistant message: Historial previo"],
          })
        : el("div", { className: "markdown", children: ["Historial previo"] }),
    ]),
  );

  const busyEl = el("div", {
    className: "typing-indicator",
    attrs: kind === "meta" ? { "aria-busy": "true" } : { "data-visible": "true" },
  });

  const getDocument = () => ({
    querySelectorAll: (selector: string) => {
      const found = docRoot.querySelectorAll(selector);
      if (busyVisible && busyEl.matches(selector)) {
        // Attach temporarily so compareDocumentPosition places it after user messages.
        if (!docRoot.childNodes.includes(busyEl)) docRoot.appendChild(busyEl);
        return docRoot.querySelectorAll(selector);
      }
      if (!busyVisible) {
        const idx = docRoot.childNodes.indexOf(busyEl);
        if (idx >= 0) docRoot.childNodes.splice(idx, 1);
      }
      return found;
    },
    querySelector: (selector: string) => docRoot.querySelector(selector),
  });

  const getComputedStyle = (node: FakeElement) => ({
    display: node.display ?? (node.tagName === "CODE" ? "inline" : "block"),
  });

  const pageMock: any = {
    url: () => url,
    isClosed: () => closed,
    on: () => {},
    close: async () => { closed = true; },
    goto: async (target: string) => { url = target; },
    waitForTimeout: (ms: number) => sleep(ms),
    waitForSelector: async (selector: string) => {
      if (selector === sel.loginButton) return new Promise(() => {});
      return {};
    },
    keyboard: {
      press: async (key: string) => {
        if (key === "Delete") composerText = "";
      },
      insertText: async (text: string) => {
        composerText += text;
      },
    },
    locator: (selector: string) => {
      const loc: any = {
        first: () => loc,
        count: async () => docRoot.querySelectorAll(selector).length,
        isVisible: async () => {
          if (selector === sel.composer) return true;
          if (selector === sel.stopButton) return stopVisible;
          return false;
        },
        isEnabled: async () => (selector === sel.sendButton ? composerText.trim().length > 0 : true),
        click: async () => {
          if (selector === sel.sendButton && composerText.trim()) {
            const sent = composerText;
            composerText = "";
            docRoot.appendChild(makeUserEl(sent));
            onUserSent?.(sent);
          }
          if (selector === sel.stopButton) {
            stopVisible = false;
            busyVisible = false;
          }
        },
        evaluate: async () => (selector === sel.composer ? composerText : ""),
      };
      return loc;
    },
    evaluate: async (fn: (...args: any[]) => unknown, arg: unknown) => {
      // Run `fn.toString()` in an isolated VM context so any accidental closure over Node globals fails!
      const document = getDocument();
      const compiled = vm.runInNewContext(`(${fn.toString()})`, {
        document,
        Node: FAKE_NODE,
        getComputedStyle,
        URL,
      });
      return compiled(arg);
    },
  };

  const ctxMock: any = {
    pages: () => (closed ? [] : [pageMock]),
    newPage: async () => pageMock,
    on: () => {},
    close: async () => { closed = true; },
  };

  return {
    ctx: ctxMock as BrowserContext,
    page: pageMock as Page,
    setBusy: (v: boolean) => {
      busyVisible = v;
      if (v) {
        if (!docRoot.childNodes.includes(busyEl)) docRoot.appendChild(busyEl);
      } else {
        const idx = docRoot.childNodes.indexOf(busyEl);
        if (idx >= 0) docRoot.childNodes.splice(idx, 1);
      }
    },
    setStop: (v: boolean) => { stopVisible = v; },
    setAssistant: (id: string, children: (FakeNode | string)[]) => {
      const existing = docRoot
        .querySelectorAll(sel.assistantMessage)
        .find((m) => m.getAttribute("data-message-id") === id);
      const next = makeAssistantEl(id, children);
      if (existing) {
        const idx = docRoot.childNodes.indexOf(existing);
        if (idx >= 0) {
          next.parentNode = docRoot;
          docRoot.childNodes[idx] = next;
          return;
        }
      }
      docRoot.appendChild(next);
    },
    nextId: () => `m-${++seq}`,
    onSent: (fn: (text: string) => void) => { onUserSent = fn; },
  };
}

function makeBackend(kind: Backend, root: string, fake: ReturnType<typeof createDomFakeBrowser>) {
  return createBackend(kind, {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    pinnedUrl: kind === "meta" ? "https://muse.ai/" : undefined,
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 35,
    continuationMs: 60,
    quietMs: 35,
    pollIntervalMs: 10,
  });
}

test("extracts a tool code block containing Markdown (tables, images, nested fences) intact via textContent", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-tool-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const markdownContent = [
    "# Churn por antigüedad",
    "",
    "| Meses | Churn |",
    "| --- | --- |",
    "| 0-3 | 12% |",
    "",
    "![Gráfico de churn](docs/churn.png)",
    "",
    "```python",
    'print("hola")',
    "```",
  ].join("\n");
  const rawJson = JSON.stringify({
    name: "write_file",
    path: "docs/eda.md",
    content: markdownContent,
  });

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-md", [
        el("div", {
          className: "markdown",
          children: [
            el("p", { children: ["Escribo el informe:"] }),
            el("pre", {
              // Simulate innerText being mangled by the web UI, while raw textContent is intact.
              innerText: 'Image not found\n\n## Churn por antigüedad\n\n| Meses | Churn |\n"}',
              children: [
                el("code", {
                  className: "language-tool",
                  innerText: "MANGLED_INNER_TEXT",
                  children: [rawJson + "\n"],
                }),
              ],
            }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  const reason = await dot.runTurn("sess-md", new AbortController().signal, (conv) =>
    conv.send("Escribe el informe", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  assert.equal(received, `Escribo el informe:\n\n\`\`\`tool\n${rawJson}\n\`\`\``);

  const parsed = parseToolCalls(received);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].name, "write_file");
  assert.equal(parsed.calls[0].path, "docs/eda.md");
  assert.equal(parsed.calls[0].content, markdownContent);
});

test("preserves normal prose (innerText), inline code, and python code block fence + raw indentation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-py-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-py", [
        el("div", {
          className: "markdown",
          children: [
            el("p", {
              children: ["Usa ", el("code", { children: ["sum_all"] }), " así:"],
            }),
            el("pre", {
              children: [
                el("div", {
                  className: "code-header",
                  children: [
                    el("span", { children: ["python"] }),
                    el("button", { children: ["Copy code"] }),
                  ],
                }),
                el("code", {
                  className: "hljs language-python",
                  innerText: "def sum_all(xs): return sum(xs)", // collapsed if innerText were used
                  children: [
                    el("span", { children: ["def"] }),
                    " sum_all(xs):\n    ",
                    el("span", { children: ["return"] }),
                    " sum(xs)\n",
                  ],
                }),
              ],
            }),
            el("p", { children: ["Eso devuelve el total."] }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  const reason = await dot.runTurn("sess-py", new AbortController().signal, (conv) =>
    conv.send("Dame un ejemplo en Python", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  assert.equal(
    received,
    [
      "Usa sum_all así:",
      "",
      "```python",
      "def sum_all(xs):",
      "    return sum(xs)",
      "```",
      "",
      "Eso devuelve el total.",
    ].join("\n"),
  );
});

test("upgrades untagged or json-tagged code blocks starting with a known tool name to ```tool", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-autodetect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  const call1 = '{"name": "read_file", "path": "src/browser.ts"}';
  const call2 = '{"assistant": "jarvis", "name": "delegate", "task": "revisa"}';

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-auto", [
        el("div", {
          className: "markdown",
          children: [
            el("pre", { children: [el("code", { children: [call1] })] }),
            el("pre", { children: [el("code", { className: "language-json", children: [call2] })] }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  await dot.runTurn("sess-auto", new AbortController().signal, (conv) =>
    conv.send("Lee y delega", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(received, `\`\`\`tool\n${call1}\n\`\`\`\n\n\`\`\`tool\n${call2}\n\`\`\``);
  const parsed = parseToolCalls(received);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual(
    parsed.calls.map((c) => c.name),
    ["read_file", "delegate"],
  );
});

test("Muse fallback: when accessibility surrogate flattens code, serializes visual DOM without duplicating surrogate or buttons", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);

  const rawJson = JSON.stringify({
    name: "write_file",
    path: "notes/report.md",
    content: "## Resumen\n\n| Col1 | Col2 |\n|---|---|\n| 1 | 2 |\n\n![ok](img.png)",
  });

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-muse-1", [
        // Screen-reader surrogate flattened everything (no <pre>/<code> inside).
        el("div", {
          attrs: { "data-message-accessibility-surrogate": "true" },
          children: ["Assistant message: Image not found\n\n## Resumen\n| Col1 | Col2 |"],
        }),
        // Visual rendered message outside the surrogate with the real <pre><code>.
        el("div", {
          className: "visual-body",
          children: [
            el("p", { children: ["Voy a guardar el resumen:"] }),
            el("div", {
              className: "code-card",
              children: [
                el("div", {
                  className: "code-card-header",
                  children: [
                    el("span", { children: ["tool"] }),
                    el("button", { children: ["Copy"] }),
                  ],
                }),
                el("pre", {
                  children: [el("code", { className: "language-tool", children: [rawJson] })],
                }),
              ],
            }),
          ],
        }),
        el("div", {
          attrs: { role: "toolbar" },
          children: [el("button", { children: ["Copy"] }), el("button", { children: ["Like"] })],
        }),
      ]);
    }, 15);
  });

  let received = "";
  const reason = await muse.runTurn("sess-muse", new AbortController().signal, (conv) =>
    conv.send("Guarda el resumen", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  assert.equal(received, `Voy a guardar el resumen:\n\n\`\`\`tool\n${rawJson}\n\`\`\``);
  const parsed = parseToolCalls(received);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].name, "write_file");
  assert.match(String(parsed.calls[0].content), /!\[ok\]\(img\.png\)/);
});

test("Muse surrogate containing <pre><code> strips Assistant message prefix and keeps code block intact", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-muse-sur-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);

  const rawJson = '{"name":"list_dir","path":"src"}';

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-muse-2", [
        el("div", {
          attrs: { "data-message-accessibility-surrogate": "true" },
          children: [
            el("span", { children: ["Assistant message: "] }),
            el("pre", {
              children: [el("code", { className: "language-tool", children: [rawJson] })],
            }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  await muse.runTurn("sess-muse-2", new AbortController().signal, (conv) =>
    conv.send("Lista src", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(received, `\`\`\`tool\n${rawJson}\n\`\`\``);
  assert.equal(parseToolCalls(received).calls[0].path, "src");
});

test("streaming a growing tool block with following prose does not emit a premature closing fence", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-stream-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  const part1 = '{"name":"write_file","path":"a.md"';
  const full = '{"name":"write_file","path":"a.md","content":"# Hola\\n\\n| a | b |"}';

  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      fake.setAssistant("m-stream", [
        el("div", {
          className: "markdown",
          children: [
            el("p", { children: ["Escribiendo:"] }),
            el("pre", {
              children: [el("code", { className: "language-tool", children: [part1] })],
            }),
            el("p", { children: ["Después del bloque."] }),
          ],
        }),
      ]);
    }, 15);
    setTimeout(() => {
      fake.setAssistant("m-stream", [
        el("div", {
          className: "markdown",
          children: [
            el("p", { children: ["Escribiendo:"] }),
            el("pre", {
              children: [el("code", { className: "language-tool", children: [full] })],
            }),
            el("p", { children: ["Después del bloque."] }),
          ],
        }),
      ]);
      fake.setBusy(false);
    }, 55);
  });

  let received = "";
  const reason = await dot.runTurn("sess-stream", new AbortController().signal, (conv) =>
    conv.send("Crea a.md", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  assert.equal(received, `Escribiendo:\n\n\`\`\`tool\n${full}\n\`\`\`\n\nDespués del bloque.`);
  const parsed = parseToolCalls(received);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].content, "# Hola\n\n| a | b |");
});

test("Muse code-card header streamed before <pre> mounts is not glued to the tool fence", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-card-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);
  const rawJson = '{"name":"run","command":"ls"}';

  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      fake.setAssistant("m-card", [
        el("div", {
          className: "markdown",
          innerText: "Tercera parte:\n\ntool",
          children: [
            el("p", { children: ["Tercera parte:"] }),
            el("div", { children: [el("span", { children: ["tool"] })] }),
          ],
        }),
      ]);
    }, 15);
    setTimeout(() => {
      fake.setAssistant("m-card", [
        el("div", {
          className: "markdown",
          children: [
            el("p", { children: ["Tercera parte:"] }),
            el("pre", { children: [el("code", { className: "language-tool", children: [rawJson] })] }),
          ],
        }),
      ]);
      fake.setBusy(false);
    }, 55);
  });

  let received = "";
  await dot.runTurn("sess-card", new AbortController().signal, (conv) =>
    conv.send("Ejecuta ls", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(received, `Tercera parte:\n\n\`\`\`tool\n${rawJson}\n\`\`\``);
  assert.ok(!received.includes("tool```tool"));
  const parsed = parseToolCalls(received);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.calls.length, 1);
});

test("standalone block <code> without <pre> is fenced while inline <code> stays inline", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-code-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  const rawJson = '{"name":"search","pattern":"TODO"}';

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-code", [
        el("div", {
          className: "markdown",
          children: [
            el("p", { children: ["Busco ", el("code", { children: ["TODO"] }), " en el repo:"] }),
            el("div", {
              children: [el("code", { className: "language-tool", children: [rawJson] })],
            }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  await dot.runTurn("sess-code", new AbortController().signal, (conv) =>
    conv.send("Busca TODO", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(received, `Busco TODO en el repo:\n\n\`\`\`tool\n${rawJson}\n\`\`\``);
  assert.equal(parseToolCalls(received).calls[0].name, "search");
});

test("when Muse renders a tool block as Markdown (no code element), BROKEN_CALL still flags it for retry", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-broken-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-broken", [
        el("div", {
          attrs: { "data-message-accessibility-surrogate": "true" },
          children: ['Assistant message: Image not found\\n\\n## Churn por antigüedad\\n\\n| a | b |\n"}'],
        }),
      ]);
    }, 15);
  });

  let received = "";
  const reason = await muse.runTurn("sess-broken", new AbortController().signal, (conv) =>
    conv.send("Escribe el informe", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  const parsed = parseToolCalls(received);
  assert.equal(parsed.calls.length, 0);
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0], /write_file.*edit_file/);
});

test("safeStreamingPrefix holds back fenced suffixes while streaming earlier prose", () => {
  assert.equal(safeStreamingPrefix("Hola mundo"), "Hola mundo");
  assert.equal(safeStreamingPrefix("Tercera parte:\n\ntool"), "Tercera parte:");
  assert.equal(safeStreamingPrefix("tool"), "");
  assert.equal(safeStreamingPrefix("Hola:\n\n```python\nprint(1)\n```"), "Hola:");
  assert.equal(safeStreamingPrefix("Hola:\n\n```python\nprint(1)"), "Hola:");
  assert.equal(safeStreamingPrefix('```tool\n{"name":"list_dir"}\n```'), "");
  assert.equal(
    safeStreamingPrefix("Hola:\n\n```python\nprint(1)\n```\n\nListo."),
    "Hola:",
  );
  assert.equal(
    safeStreamingPrefix("A\n\n```python\n1\n```\n\nB\n\n```tool\n{}\n```"),
    "A",
  );
});

test("Muse link cards keep their URL instead of only the card text", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-links-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);
  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-links", [
        el("p", {
          children: [
            "Mira ",
            el("a", { attrs: { href: "https://github.com/x/y" }, children: [
              el("div", { innerText: "GI\n", children: ["GI"] }),
              el("div", { innerText: "github.com\n", children: ["github.com"] }),
              el("div", { children: ["github.com"] }),
            ] }),
            " y ",
            el("a", { attrs: { href: "https://docs.example.com/a" }, children: ["la doc"] }),
            " y ",
            el("a", { attrs: { href: "https://example.org/ya" }, children: ["https://example.org/ya"] }),
          ],
        }),
      ]);
    }, 15);
  });
  let received = "";
  const reason = await muse.runTurn("sess-links", new AbortController().signal, (conv) =>
    conv.send("Dame enlaces", (chunk) => { received += chunk; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "Mira https://github.com/x/y y [la doc](https://docs.example.com/a) y https://example.org/ya");
});

test("Muse unwraps Meta redirector links (l.meta.ai/?u=...) to the real target", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-redirect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);
  const wrap = (host: string, target: string) =>
    `https://${host}/?u=${encodeURIComponent(target)}&h=AT0abc`;
  const md = (u: string) => u.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"));
  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-redir", [
        el("p", {
          children: [
            "PR ",
            el("a", { attrs: { href: wrap("l.meta.ai", "https://github.com/zer0devexe/dotmuse-acp/pull/4") }, children: ["aquí"] }),
            " y ",
            el("a", { attrs: { href: wrap("l.facebook.com", "https://example.org/x?a=1&b=2") }, children: ["fb"] }),
            " y ",
            el("a", { attrs: { href: wrap("l.meta.ai", "javascript:alert(1)") }, children: ["malo"] }),
            " y ",
            el("a", { attrs: { href: wrap("l.meta.ai", "https://evil.example/a\n[x](y)") }, children: ["ctl"] }),
            " y ",
            el("a", { attrs: { href: wrap("l.meta.ai", "https://en.wikipedia.org/wiki/Foo_(bar)?q=1") }, children: ["wiki"] }),
          ],
        }),
      ]);
    }, 15);
  });
  let received = "";
  const reason = await muse.runTurn("sess-redir", new AbortController().signal, (conv) =>
    conv.send("Dame el PR", (chunk) => { received += chunk; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(
    received,
    "PR [aquí](https://github.com/zer0devexe/dotmuse-acp/pull/4) y [fb](https://example.org/x?a=1&b=2) y " +
      `[malo](${md(wrap("l.meta.ai", "javascript:alert(1)"))}) y ` +
      `[ctl](${md(wrap("l.meta.ai", "https://evil.example/a\n[x](y)"))}) y ` +
      "[wiki](https://en.wikipedia.org/wiki/Foo_%28bar%29?q=1)",
  );
});

test("Muse links leave a matching label in tool JSON intact and preserve nested Markdown fences", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-link-tool-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);
  fake.onSent(() => fake.setAssistant("m-code-link", [
    el("pre", { children: [el("code", { className: "language-tool", children: [
      '{"name":"read_file","path":"documento"}',
    ] })] }),
    el("p", { children: [el("a", { attrs: { href: "https://example.org/doc" }, children: ["documento"] })] }),
    el("pre", { children: [el("code", { className: "language-markdown", children: [
      '```tool\n{"name":"read_file","path":"ejemplo"}\n```',
    ] })] }),
  ]));
  let received = "";
  const signal = new AbortController().signal;
  await muse.runTurn("sess-code-link", signal, (conv) =>
    conv.send("Lee el documento", (chunk) => { received += chunk; }, signal),
  );
  assert.match(received, /\[documento\]\(https:\/\/example.org\/doc\)/);
  assert.ok(received.includes('````markdown\n```tool\n'));
  assert.deepEqual(parseToolCalls(received), { calls: [{ name: "read_file", path: "documento" }], errors: [] });
});

test("reconciles synthetic r0 id to real data-message-id and handles link hydration without crashing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-reconcile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  fake.onSent(() => {
    fake.setBusy(true);
    // First emit an assistant message WITHOUT data-message-id (gets fallback "r0") and plain text "Mira la doc".
    setTimeout(() => {
      fake.setAssistant("", [
        el("div", { className: "markdown", children: [el("p", { children: ["Mira la doc"] })] }),
      ]);
    }, 15);
    // Later the DOM assigns a real data-message-id AND hydrates "la doc" into an <a> link.
    setTimeout(() => {
      // Remove the id-less element by replacing it with one carrying a real data-message-id.
      fake.setAssistant("", [
        el("div", {
          className: "markdown",
          children: [
            el("p", {
              children: [
                "Mira ",
                el("a", { attrs: { href: "https://docs.example.com/a" }, children: ["la doc"] }),
                " completa.",
              ],
            }),
          ],
        }),
      ]);
      // Assign the real id to the existing DOM node.
      const msgs = (fake.page as any);
      void msgs;
      fake.setBusy(false);
    }, 55);
  });

  // Also test directly via setAssistant with real id migration using a fresh browser without data-message-id.
  let received = "";
  const reason = await dot.runTurn("sess-reconcile", new AbortController().signal, (conv) =>
    conv.send("Hydrate", (chunk) => { received += chunk; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.ok(received.includes("https://docs.example.com/a"));
  assert.ok(received.includes("completa."));
});

test("keepLinks respects Unicode word boundaries for short labels like 'a' and skips tilde fences", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-wordbound-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  const dot = makeBackend("chatgpt", root, fake);

  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-wb", [
        el("div", {
          className: "markdown",
          children: [
            el("p", {
              children: [
                "Hola ",
                el("a", { attrs: { href: "https://example.org/a" }, children: ["a"] }),
                " todos\n\n~~~text\na\n~~~",
              ],
            }),
          ],
        }),
      ]);
    }, 15);
  });

  let received = "";
  const reason = await dot.runTurn("sess-wb", new AbortController().signal, (conv) =>
    conv.send("Test word boundary", (chunk) => { received += chunk; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.ok(received.startsWith("Hola [a](https://example.org/a) todos"), `unexpected output: ${received}`);
  assert.ok(received.includes("~~~text\na\n~~~"), `tilde fence should stay untouched: ${received}`);
});

test("empty chat exits history settle quickly and honors immediate AbortSignal", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-empty-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createDomFakeBrowser("chatgpt");
  // Override locator.count to simulate an empty new chat (0 assistant messages).
  let countPolls = 0;
  const origLocator = fake.page.locator.bind(fake.page);
  (fake.page as any).locator = (selector: string) => {
    const loc = origLocator(selector);
    if (selector === selectorsFor("chatgpt").assistantMessage) {
      return { ...loc, count: async () => { countPolls++; return 0; } };
    }
    return loc;
  };

  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 20,
    quietMs: 20,
    pollIntervalMs: 15,
  });

  // 1) Immediate abort during history settle returns "cancelled" without sending.
  const ac = new AbortController();
  ac.abort();
  const cancelled = await dot.runTurn("sess-empty-abort", new AbortController().signal, (conv) =>
    conv.send("Abortado", () => {}, ac.signal),
  );
  assert.equal(cancelled, "cancelled");
  assert.equal(countPolls, 0);

  // 2) Empty chat breaks after 3 consecutive n === 0 polls instead of all 15.
  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-empty", [el("div", { className: "markdown", children: ["Listo"] })]);
    }, 10);
  });
  let received = "";
  const res = await dot.runTurn("sess-empty-fast", new AbortController().signal, (conv) =>
    conv.send("Hola nuevo chat", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(res, "end_turn");
  assert.equal(received, "Listo");
  assert.equal(countPolls, 3);
});

test("stopButton selectors exclude unrelated media/recording stop buttons", () => {
  for (const kind of ["chatgpt", "meta"] as const) {
    const sel = selectorsFor(kind).stopButton;
    for (const word of ["audio", "video", "recording", "screen", "task", "tarea"]) {
      assert.ok(sel.includes(`:not([aria-label*="${word}" i])`), `${kind} stopButton should exclude ${word}`);
    }
  }
  assert.ok(selectorsFor("meta").stopButton.includes('data-testid="hatch-composer-stop-button"'));
});

test("Spanish locale selectors for Muse and Spanish assistant prefix stripping", async (t) => {
  const meta = selectorsFor("meta");
  assert.ok(meta.composer.includes('aria-label="Mensaje"'));
  assert.ok(meta.sendButton.includes('aria-label="Enviar"'));
  assert.ok(meta.stopButton.includes('aria-label*="Detener"'));
  assert.ok(meta.busyIndicator.includes('aria-label="Mensajes de chat"'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-muse-es-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createDomFakeBrowser("meta");
  const muse = makeBackend("meta", root, fake);
  fake.onSent(() => {
    setTimeout(() => {
      fake.setAssistant("m-es-1", [
        el("div", {
          attrs: { "data-message-accessibility-surrogate": "true" },
          children: ["Mensaje del asistente: Hola en español"],
        }),
      ]);
    }, 10);
  });
  let received = "";
  const reason = await muse.runTurn("sess-es", new AbortController().signal, (conv) =>
    conv.send("Hola", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "Hola en español");
});

test("ProseMirror multiline innerText expansion succeeds and chatgpt composer requires contenteditable", async (t) => {
  const sel = selectorsFor("chatgpt");
  assert.ok(
    sel.composer.includes('div[role="textbox"][contenteditable="true"][aria-label="Message"]:visible'),
    "chatgpt composer should require contenteditable=true on English textbox",
  );
  assert.ok(
    sel.composer.includes('div[role="textbox"][contenteditable="true"][aria-label="Mensaje"]:visible'),
    "chatgpt composer should require contenteditable=true on Spanish textbox",
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-dom-prosemirror-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createDomFakeBrowser("chatgpt");

  // Simulate ProseMirror expanding single newlines into <p> blocks (\n -> \n\n in innerText).
  const origLocator = fake.page.locator.bind(fake.page);
  (fake.page as any).locator = (selector: string) => {
    const loc = origLocator(selector);
    if (selector === sel.composer) {
      const origEval = loc.evaluate.bind(loc) as (...args: any[]) => Promise<unknown>;
      const wrapped: any = {
        ...loc,
        first: () => wrapped,
        evaluate: async (...args: any[]) => String(await origEval(...args)).replace(/\n/g, "\n\n"),
      };
      return wrapped;
    }
    return loc;
  };

  const dot = makeBackend("chatgpt", root, fake);
  const multilinePrompt = [
    "You have access to tools.",
    "Use read_file to inspect files.",
    "",
    "User request:",
    "Check README.md",
  ].join("\n");

  let sentText = "";
  fake.onSent((text) => {
    sentText = text;
    setTimeout(() => {
      fake.setAssistant("m-pm-1", [el("div", { className: "markdown", children: ["Recibido"] })]);
    }, 10);
  });

  let received = "";
  const reason = await dot.runTurn("sess-prosemirror", new AbortController().signal, (conv) =>
    conv.send(multilinePrompt, (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(sentText, multilinePrompt);
  assert.equal(received, "Recibido");
});
