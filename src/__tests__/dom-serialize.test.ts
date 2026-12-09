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
    let cur: FakeElement | null = this;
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
    let root: FakeElement = this;
    while (root.parentNode) root = root.parentNode;
    const order: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      order.push(el);
      for (const c of el.childNodes) if (c.nodeType === 1) visit(c as FakeElement);
    };
    visit(root);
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
    evaluate: async (fn: Function, arg: unknown) => {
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

test("nextStreamChunk never throws when the reply is rewritten after streaming began", async () => {
  const { nextStreamChunk } = await import("../browser.js");
  assert.deepEqual(nextStreamChunk("Hola", "Hola mundo", false), { chunk: " mundo", emitted: "Hola mundo" });
  assert.deepEqual(nextStreamChunk("Hola mundo", "Adiós", false), { chunk: "", emitted: "Hola mundo" });
  assert.deepEqual(nextStreamChunk("Hola mundo", "Hola", true), { chunk: "", emitted: "Hola mundo" });
  const final = 'Voy:\n\n```tool\n{"name":"list_dir"}\n```';
  const r = nextStreamChunk("Voy a mirar", final, true);
  assert.equal(r.chunk, "\n\n" + final);
  assert.ok(("Voy a mirar" + r.chunk).includes('```tool\n{"name":"list_dir"}\n```'));
});
