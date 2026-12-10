import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { createBackend } from "../browser.js";
import { agentLoop, type Session } from "../agent.js";
import { selectorsFor, type Backend } from "../selectors.js";
import { ConversationStore } from "../sessions.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type FakePageOpts = {
  backend: Backend;
  hasNewChatButton?: boolean;
  newChatInSidebar?: boolean;
  initialMessages?: number;
  onNewChat?: (page: FakePageState) => void;
  invalidSavedUrls?: Set<string>;
  /** The new-chat button opens a create menu; the chat starts from its menu entry. */
  newChatMenu?: boolean;
  /** Called on page.keyboard.press(key). */
  onKey?: (page: FakePageState, key: string) => void;
  /** Only the generic fallback list is visible (the exact button is not on the page). */
  noExactButton?: boolean;
  /** The new-chat button only renders this many ms after the page loads (hydration). */
  buttonDelayMs?: number;
  /** Awaited inside the sidebar toggle's isVisible() read (lets a test cancel mid-read). */
  onToggleVisible?: () => Promise<void> | void;
};

type FakePageState = {
  id: number;
  url: string;
  closed: boolean;
  messages: number;
  sidebarOpen: boolean;
  /** When true, message-count reads throw (simulates a broken selector / detached frame). */
  countFails?: boolean;
  newChatClicks: number;
  /** Clicks on the sidebar toggle. */
  toggleClicks: number;
  /** Selector of each new-chat click, in order. */
  clickedSelectors: string[];
  menuOpen: boolean;
  gotoHistory: string[];
  closeListeners: (() => void)[];
  page: Page;
};

function createFakeBrowser(opts: FakePageOpts) {
  const sel = selectorsFor(opts.backend);
  const isNewChatBtn = (s: string) =>
    Boolean((s === sel.newChatButton && sel.newChatButton) || (!opts.noExactButton && s === sel.newChatButtonExact && sel.newChatButtonExact));
  const states: FakePageState[] = [];
  let nextId = 1;

  function makePage(initialUrl = "about:blank"): FakePageState {
    const state: FakePageState = {
      id: nextId++,
      url: initialUrl,
      closed: false,
      messages: opts.initialMessages ?? 0,
      sidebarOpen: !opts.newChatInSidebar,
      newChatClicks: 0,
      toggleClicks: 0,
      clickedSelectors: [],
      menuOpen: false,
      gotoHistory: [],
      closeListeners: [],
      page: null as unknown as Page,
    };

    const created = Date.now();
    const pageMock: any = {
      keyboard: { press: async (key: string) => opts.onKey?.(state, key) },
      url: () => state.url,
      isClosed: () => state.closed,
      on: (ev: string, fn: () => void) => {
        if (ev === "close") state.closeListeners.push(fn);
      },
      close: async () => {
        if (state.closed) return;
        state.closed = true;
        const idx = states.indexOf(state);
        if (idx >= 0) states.splice(idx, 1);
        for (const fn of state.closeListeners) fn();
      },
      goto: async (target: string) => {
        state.gotoHistory.push(target);
        if (opts.invalidSavedUrls?.has(target)) {
          // Simulate deleted chat redirecting back to home.
          state.url = opts.backend === "meta" ? "https://muse.ai/" : "https://chatgpt.com/";
          state.messages = opts.initialMessages ?? 0;
        } else {
          state.url = target;
        }
      },
      waitForTimeout: (ms: number) => sleep(Math.min(ms, 5)),
      waitForSelector: async (selector: string) => {
        if (selector === sel.composer) return {};
        if (selector === sel.loginButton) return new Promise(() => {}); // logged in
        return {};
      },
      locator: (selector: string) => {
        const loc: any = {
          first: () => loc,
          count: async () => {
            if (selector === sel.userMessage || selector === sel.assistantMessage) {
              if (state.countFails) throw new Error("count failed");
              return state.messages;
            }
            return 0;
          },
          isVisible: async () => {
            if (selector === sel.composer) return state.url !== "about:blank";
            if (isNewChatBtn(selector)) {
              if (opts.buttonDelayMs && Date.now() - created < opts.buttonDelayMs) return false;
              return Boolean(opts.hasNewChatButton && state.sidebarOpen);
            }
            if (selector === sel.sidebarToggle && sel.sidebarToggle) {
              await opts.onToggleVisible?.();
              return Boolean(opts.newChatInSidebar && !state.sidebarOpen);
            }
            if (selector === sel.newChatMenuItem && sel.newChatMenuItem) return state.menuOpen;
            return false;
          },
          waitFor: async () => {
            if (!(await loc.isVisible())) throw new Error("not visible");
          },
          click: async () => {
            if (selector === sel.sidebarToggle) {
              state.toggleClicks++;
              state.sidebarOpen = true;
              return;
            }
            if (isNewChatBtn(selector)) {
              state.newChatClicks++;
              state.clickedSelectors.push(selector);
              if (opts.newChatMenu) state.menuOpen = true;
              else opts.onNewChat?.(state);
            }
            if (selector === sel.newChatMenuItem && state.menuOpen) {
              state.menuOpen = false;
              opts.onNewChat?.(state);
            }
          },
        };
        return loc;
      },
    };
    state.page = pageMock as Page;
    states.push(state);
    return state;
  }

  // Start with a single initial blank tab like Chromium does.
  makePage("about:blank");

  const ctxMock: any = {
    pages: () => states.filter((s) => !s.closed).map((s) => s.page),
    newPage: async () => makePage("about:blank").page,
    on: () => {},
    close: async () => {
      for (const s of [...states]) await s.page.close();
    },
  };

  return {
    ctx: ctxMock as BrowserContext,
    states,
    findState: (page: Page) => states.find((s) => s.page === page),
  };
}

function makeSession(cwd: string, assistant = "dot"): Session {
  return { assistant, busy: Promise.resolve(), cwd, primed: new Set(), alwaysAllow: new Set() };
}

function makeFakeClient(onPermission?: (req: any) => Promise<any>) {
  const notifications: any[] = [];
  return {
    notifications,
    notify: (method: string, params: any) => notifications.push({ method, params }),
    request: async (method: string, params: any) => {
      if (method === "session/request_permission" && onPermission) return onPermission(params);
      return { outcome: { outcome: "selected", optionId: "allow" } };
    },
  };
}

test("ChatGPT Dot serializes full multi-step agentLoop turns and sends context-switch notice", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-iso-dot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projA = path.join(root, "projA");
  const projB = path.join(root, "projB");
  fs.mkdirSync(projA);
  fs.mkdirSync(projB);
  fs.writeFileSync(path.join(projA, "a.txt"), "hello from A\n");
  fs.writeFileSync(path.join(projB, "b.txt"), "hello from B\n");

  const browser = createFakeBrowser({ backend: "chatgpt" });
  const trace: string[] = [];
  const sentPrompts: { tag: string; text: string }[] = [];
  let activeInSend = 0;

  const b = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, text, onDelta) => {
      assert.equal(++activeInSend, 1, "concurrent sendRaw on shared Dot tab!");
      try {
        const tag = text.includes("PROMPT_A2") ? "A2"
          : text.includes("PROMPT_A") || text.includes("hello from A") || text.includes("a.txt") ? "A"
          : "B";
        sentPrompts.push({ tag, text });
        trace.push(`${tag}:send`);
        await sleep(20);
        if (text.includes("PROMPT_A1")) {
          onDelta('```tool\n{"name":"read_file","path":"a.txt"}\n```');
        } else if (text.includes("hello from A")) {
          onDelta('```tool\n{"name":"list_dir","path":"."}\n```');
        } else if (text.includes("PROMPT_B1")) {
          onDelta('```tool\n{"name":"read_file","path":"b.txt"}\n```');
        } else {
          onDelta(`done:${tag}`);
        }
        trace.push(`${tag}:recv`);
        return "end_turn";
      } finally {
        activeInSend--;
      }
    },
  });

  assert.equal(b.supportsNewChat, false);

  const client = makeFakeClient();
  const sessA = makeSession(projA, "dot");
  const sessB = makeSession(projB, "dot");

  const runSession = (sessionId: string, s: Session, prompt: string) =>
    b.runTurn(sessionId, new AbortController().signal, async (conv) => {
      assert.equal(conv.isolated, false);
      const contextSwitched = !conv.isolated && b.didSessionSwitch(sessionId, s.cwd);
      return agentLoop(
        client,
        sessionId,
        s,
        "dot",
        prompt,
        (msg, cb) => conv.send(msg, cb, new AbortController().signal),
        () => {},
        new AbortController().signal,
        {
          contextSwitched,
          onFirstStepSent: () => b.recordSharedSession(sessionId, s.cwd),
        },
      );
    });

  // Start Session A, then start Session B while Session A is mid-agentLoop.
  const turnA = runSession("session-aaaa", sessA, "PROMPT_A1");
  await sleep(10);
  const turnB = runSession("session-bbbb", sessB, "PROMPT_B1");

  const [resA, resB] = await Promise.all([turnA, turnB]);
  assert.equal(resA, "end_turn");
  assert.equal(resB, "end_turn");

  // All 3 steps of Session A (initial + read_file + list_dir) MUST finish before Session B starts.
  assert.deepEqual(trace, [
    "A:send", "A:recv",
    "A:send", "A:recv",
    "A:send", "A:recv",
    "B:send", "B:recv",
    "B:send", "B:recv",
  ]);

  // Now Session A runs a second turn after Session B used the shared Dot chat:
  // Session A is already primed, so it should get the context-switch notice with projA.
  await runSession("session-aaaa", sessA, "PROMPT_A2");
  const a2Prompt = sentPrompts.find((p) => p.tag === "A2");
  assert.ok(a2Prompt, "expected A2 prompt");
  assert.match(a2Prompt.text, /Cambio de sesión/);
  assert.ok(a2Prompt.text.includes(projA), "context-switch notice should mention Session A's cwd");
});

test("Cross-process ChatGPT Dot instances serialize full agentLoop turns via profile lockfile", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-xproc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, "profile");
  const projA = path.join(root, "projA");
  const projB = path.join(root, "projB");
  fs.mkdirSync(projA);
  fs.mkdirSync(projB);
  fs.writeFileSync(path.join(projA, "f.txt"), "fromA");

  const browser = createFakeBrowser({ backend: "chatgpt" });
  const trace: string[] = [];

  const makeProcBackend = (label: string) =>
    createBackend("chatgpt", {
      dataDir: root,
      profileDir,
      lockPollMs: 5,
      getContext: async () => browser.ctx,
      sendRaw: async (_page, text, onDelta) => {
        trace.push(`${label}:start`);
        await sleep(25);
        if (text.includes("CALL_TOOL")) onDelta('```tool\n{"name":"read_file","path":"f.txt"}\n```');
        else onDelta(`reply:${label}`);
        trace.push(`${label}:end`);
        return "end_turn";
      },
    });

  // Two independent backend objects sharing only `profileDir` (simulates 2 dots-acp processes).
  const proc1 = makeProcBackend("P1");
  const proc2 = makeProcBackend("P2");
  const client = makeFakeClient();
  const s1 = makeSession(projA, "dot");
  const s2 = makeSession(projB, "dot");

  const run1 = proc1.runTurn("sess-1", new AbortController().signal, async (conv) =>
    agentLoop(client, "sess-1", s1, "dot", "CALL_TOOL", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal, {
      onFirstStepSent: () => proc1.recordSharedSession("sess-1", s1.cwd),
    }),
  );
  await sleep(10);
  const run2 = proc2.runTurn("sess-2", new AbortController().signal, async (conv) => {
    assert.equal(proc2.didSessionSwitch("sess-2", s2.cwd), true, "proc2 should see proc1 wrote last");
    return agentLoop(client, "sess-2", s2, "dot", "SIMPLE", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal, {
      onFirstStepSent: () => proc2.recordSharedSession("sess-2", s2.cwd),
    });
  });

  await Promise.all([run1, run2]);
  assert.deepEqual(trace, ["P1:start", "P1:end", "P1:start", "P1:end", "P2:start", "P2:end"]);
});

test("Muse opens an isolated tab+chat per session, persists URL, runs concurrently, and restores on resume", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-iso-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projA = path.join(root, "projA");
  const projB = path.join(root, "projB");
  fs.mkdirSync(projA);
  fs.mkdirSync(projB);

  let chatSeq = 0;
  const browser = createFakeBrowser({
    backend: "meta",
    hasNewChatButton: true,
    newChatInSidebar: true, // also verifies sidebarToggle is clicked first!
    initialMessages: 3,
    onNewChat: (state) => {
      chatSeq++;
      state.messages = 0;
      state.url = `https://muse.ai/c/side-${chatSeq}`;
    },
  });

  const usedUrls = new Map<string, string>();
  const events: string[] = [];

  const makeMuse = () =>
    createBackend("meta", {
      dataDir: root,
      profileDir: path.join(root, "meta-profile"),
      newChatSettleMs: 50, newChatButtonWaitMs: 40,
      lockPollMs: 5,
      getContext: async () => browser.ctx,
      sendRaw: async (page, text, onDelta) => {
        const who = text.includes("FROM_A") ? "A" : "B";
        usedUrls.set(`${who}:${events.length}`, page.url());
        events.push(`${who}:start`);
        await sleep(30);
        onDelta(`ok:${who}`);
        events.push(`${who}:end`);
        return "end_turn";
      },
    });

  const muse1 = makeMuse();
  assert.equal(muse1.supportsNewChat, true);

  const client = makeFakeClient();
  const sA = makeSession(projA, "muse");
  const sB = makeSession(projB, "muse");

  const runA = muse1.runTurn("sess-A", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    return agentLoop(client, "sess-A", sA, "muse", "FROM_A", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal);
  });
  const runB = muse1.runTurn("sess-B", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    return agentLoop(client, "sess-B", sB, "muse", "FROM_B", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal);
  });

  await Promise.all([runA, runB]);

  // Distinct persisted URLs for sess-A and sess-B.
  const store = new ConversationStore(root);
  const urlA = store.get("meta", "sess-A");
  const urlB = store.get("meta", "sess-B");
  assert.ok(urlA && urlB, "expected both conversation URLs to be saved");
  assert.notEqual(urlA, urlB);
  assert.equal(browser.ctx.pages().length, 2, "expected two dedicated tabs");

  // Concurrency: both started before both finished (isolated tabs don't block each other).
  assert.ok(events.indexOf("B:start") < events.indexOf("A:end") || events.indexOf("A:start") < events.indexOf("B:end"));

  // Simulate process restart + session/resume for sess-A on a fresh browser context:
  // It should navigate straight to urlA without clicking newChatButton!
  const browser2 = createFakeBrowser({
    backend: "meta",
    hasNewChatButton: true,
    onNewChat: () => { throw new Error("should not create a new chat when restoring saved URL"); },
  });
  let restoredUrl = "";
  const muse2 = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 50, newChatButtonWaitMs: 40,
    getContext: async () => browser2.ctx,
    sendRaw: async (page, _text, onDelta) => {
      restoredUrl = page.url();
      onDelta("resumed");
      return "end_turn";
    },
  });

  const resumed = await muse2.runTurn("sess-A", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    assert.equal(conv.url, urlA);
    return conv.send("hi again", () => {}, new AbortController().signal);
  });
  assert.equal(resumed, "end_turn");
  assert.equal(restoredUrl, urlA);
});

test("Muse captures lazy conversation URL assigned after the first message and recovers deleted saved URL", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-lazy-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const browser = createFakeBrowser({
    backend: "meta",
    hasNewChatButton: true,
    initialMessages: 2,
    onNewChat: (state) => {
      // Clears messages, but leaves URL at https://muse.ai/ until first message is sent.
      state.messages = 0;
    },
  });

  const muse = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 50, newChatButtonWaitMs: 40,
    getContext: async () => browser.ctx,
    sendRaw: async (page, _text, onDelta) => {
      const st = browser.findState(page)!;
      if (st.url === "https://muse.ai/") st.url = "https://muse.ai/chat/lazy-42";
      onDelta("hello");
      return "end_turn";
    },
  });

  await muse.runTurn("sess-lazy", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    return conv.send("first message", () => {}, new AbortController().signal);
  });

  const store = new ConversationStore(root);
  assert.equal(store.get("meta", "sess-lazy"), "https://muse.ai/chat/lazy-42");

  // Now simulate that saved URL was deleted (redirects to home): backend should recreate a fresh chat.
  let created = 0;
  const browser2 = createFakeBrowser({
    backend: "meta",
    hasNewChatButton: true,
    invalidSavedUrls: new Set(["https://muse.ai/chat/lazy-42"]),
    onNewChat: (state) => {
      created++;
      state.messages = 0;
      state.url = "https://muse.ai/chat/recreated-99";
    },
  });
  const muse2 = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 50, newChatButtonWaitMs: 40,
    getContext: async () => browser2.ctx,
    sendRaw: async (_page, _text, onDelta) => {
      onDelta("fresh");
      return "end_turn";
    },
  });

  await muse2.runTurn("sess-lazy", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    assert.equal(conv.url, "https://muse.ai/chat/recreated-99");
    return conv.send("retry", () => {}, new AbortController().signal);
  });
  assert.equal(created, 1);
  assert.equal(store.get("meta", "sess-lazy"), "https://muse.ai/chat/recreated-99");
});

test("Muse falls back cleanly to shared chat with full-turn serialization when newChatButton is absent", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-fallback-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projA = path.join(root, "projA");
  const projB = path.join(root, "projB");
  fs.mkdirSync(projA);
  fs.mkdirSync(projB);
  fs.writeFileSync(path.join(projA, "x.txt"), "payload");

  const browser = createFakeBrowser({ backend: "meta", hasNewChatButton: false });
  const trace: string[] = [];

  const muse = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 30, newChatButtonWaitMs: 40,
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, text, onDelta) => {
      const who = text.includes("TOOL_A") || text.includes("payload") ? "A" : "B";
      trace.push(`${who}:start`);
      await sleep(20);
      if (text.includes("TOOL_A")) onDelta('```tool\n{"name":"read_file","path":"x.txt"}\n```');
      else onDelta("ok");
      trace.push(`${who}:end`);
      return "end_turn";
    },
  });

  const client = makeFakeClient();
  const sA = makeSession(projA, "muse");
  const sB = makeSession(projB, "muse");

  const runA = muse.runTurn("sess-A", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, false);
    return agentLoop(client, "sess-A", sA, "muse", "TOOL_A", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal);
  });
  await sleep(10);
  const runB = muse.runTurn("sess-B", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, false);
    return agentLoop(client, "sess-B", sB, "muse", "PLAIN_B", (m, cb) => conv.send(m, cb, new AbortController().signal), () => {}, new AbortController().signal);
  });

  await Promise.all([runA, runB]);
  assert.deepEqual(trace, ["A:start", "A:end", "A:start", "A:end", "B:start", "B:end"]);
  assert.equal(browser.ctx.pages().length, 1, "fallback should not leak extra tabs");
});

test("Muse cancellation while waiting for the new-chat button stops polling with no click or send", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cancel-newchat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The button would hydrate after 300 ms, well inside the 5 s wait; we cancel at 40 ms.
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, buttonDelayMs: 300, initialMessages: 2,
    onNewChat: (s) => { s.messages = 0; },
  });
  let sends = 0;
  let keys = 0;
  const muse = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 30, newChatButtonWaitMs: 5_000,
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async () => { sends++; return "end_turn"; },
  });
  for (const s of browser.states) s.page.keyboard.press = async () => { keys++; };

  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 40);
  let fnCalled = false;
  const res = await muse.runTurn("sess-cancel", ac.signal, async () => { fnCalled = true; return "end_turn"; });
  const elapsed = Date.now() - started;

  assert.equal(res, "cancelled");
  assert.ok(elapsed < 250, `polling should stop at once on cancel (took ${elapsed} ms)`);
  await sleep(400); // past hydration: nothing may click late
  assert.equal(fnCalled, false);
  assert.equal(sends, 0, "no message may be sent");
  assert.equal(keys, 0, "no shortcut fallback");
  assert.deepEqual(browser.states.map((s) => s.newChatClicks), browser.states.map(() => 0), "no new-chat click");
});

test("Muse cancellation during the sidebar toggle visibility read does not click the toggle", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cancel-toggle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ac = new AbortController();
  // The button lives in a closed sidebar: polling times out and the toggle path runs.
  // The cancel lands while isVisible() on the toggle is pending (and it resolves true).
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, newChatInSidebar: true, initialMessages: 2,
    onNewChat: (s) => { s.messages = 0; },
    onToggleVisible: async () => { ac.abort(); await sleep(5); },
  });
  let sends = 0;
  const muse = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    newChatSettleMs: 30, newChatButtonWaitMs: 20,
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async () => { sends++; return "end_turn"; },
  });
  let fnCalled = false;
  const res = await muse.runTurn("sess-cancel-toggle", ac.signal, async () => { fnCalled = true; return "end_turn"; });

  assert.equal(res, "cancelled");
  await sleep(50);
  assert.equal(fnCalled, false);
  assert.equal(sends, 0, "no message may be sent");
  assert.deepEqual(browser.states.map((s) => s.toggleClicks), browser.states.map(() => 0), "no sidebar toggle click");
  assert.deepEqual(browser.states.map((s) => s.newChatClicks), browser.states.map(() => 0), "no new-chat click");
});

test("Pinned conversation URL disables per-session chats and serializes turns", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-pinned-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const browser = createFakeBrowser({ backend: "meta", hasNewChatButton: true });
  let seenUrl = "";
  const muse = createBackend("meta", {
    dataDir: root,
    profileDir: path.join(root, "meta-profile"),
    pinnedUrl: "https://muse.ai/c/pinned-1",
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (page, _text, onDelta) => {
      seenUrl = page.url();
      onDelta("ok");
      return "end_turn";
    },
  });

  assert.equal(muse.supportsNewChat, false);
  await muse.runTurn("sess-1", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, false);
    return conv.send("hi", () => {}, new AbortController().signal);
  });
  assert.equal(seenUrl, "https://muse.ai/c/pinned-1");
});

test("Cancellation while queued and while awaiting tool permission releases lock immediately", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);

  const browser = createFakeBrowser({ backend: "chatgpt" });
  let permStarted!: () => void;
  const permGate = new Promise<void>((r) => (permStarted = r));

  // Client whose permission request never resolves on its own (tests abort race).
  const client = makeFakeClient(async () => {
    permStarted();
    return new Promise(() => {});
  });

  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, text, onDelta) => {
      if (text.includes("NEEDS_PERM")) {
        onDelta('```tool\n{"name":"write_file","path":"out.txt","content":"x"}\n```');
      } else {
        onDelta("ran");
      }
      return "end_turn";
    },
  });

  const acA = new AbortController();
  const acB = new AbortController();
  const acC = new AbortController();
  const sA = makeSession(proj, "dot");
  const sB = makeSession(proj, "dot");
  const sC = makeSession(proj, "dot");

  const turnA = dot.runTurn("sess-A", acA.signal, async (conv) =>
    agentLoop(client, "sess-A", sA, "dot", "NEEDS_PERM", (m, cb) => conv.send(m, cb, acA.signal), () => {}, acA.signal),
  );
  await permGate;

  // Queue Session B behind Session A, then cancel Session B immediately.
  const turnB = dot.runTurn("sess-B", acB.signal, async (conv) =>
    agentLoop(client, "sess-B", sB, "dot", "SHOULD_NOT_RUN", (m, cb) => conv.send(m, cb, acB.signal), () => {}, acB.signal),
  );
  // Queue Session C behind Session B.
  const turnC = dot.runTurn("sess-C", acC.signal, async (conv) =>
    agentLoop(client, "sess-C", sC, "dot", "RUN_C", (m, cb) => conv.send(m, cb, acC.signal), () => {}, acC.signal),
  );

  await sleep(10);
  acB.abort();
  assert.equal(await turnB, "cancelled");
  assert.equal(sB.primed.has("dot"), false, "cancelled-before-send session must not be marked primed");

  // Now cancel Session A while stuck on permission -> must release lock so Session C finishes!
  acA.abort();
  assert.equal(await turnA, "cancelled");
  assert.equal(await turnC, "end_turn");
});

test("agentLoop streams prose and reports text tool calls through ACP updates", async () => {
  const updates: string[] = [];
  const client = {
    notify: (_method: string, event: { update: { sessionUpdate: string } }) => {
      updates.push(event.update.sessionUpdate);
    },
  };
  let output = "";
  let sends = 0;
  const reason = await agentLoop(client, "sess-prose", makeSession(process.cwd()), "muse", "Lista los archivos",
    async (_msg, cb) => {
      if (sends++ === 0) {
        cb("Voy a mirar.\n``");
        assert.equal(output, "Voy a mirar.\n");
        cb('`tool\n{"name":"list_dir","path":"."}\n```');
        assert.equal(output, "Voy a mirar.\n");
      } else {
        cb("Listo.");
      }
      return "end_turn";
    }, (chunk) => { output += chunk; }, new AbortController().signal);
  assert.equal(reason, "end_turn");
  assert.equal(output, "Voy a mirar.\n\n\nListo.");
  assert.deepEqual(updates, ["tool_call", "tool_call_update", "tool_call_update"]);
});

test("agentLoop does not present a stale, unexecuted tool call as the final answer", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.txt"), "hola");
  const s = makeSession(dir);
  s.primed.add("dot");
  const toolReply = 'Leo el archivo:\n\n```tool\n{"name":"read_file","path":"a.txt"}\n```';
  let sends = 0;
  let out = "";
  const reason = await agentLoop(makeFakeClient(), "sess-stale", s, "dot", "lee a.txt",
    async (_msg, cb) => { sends++; cb(toolReply); return "end_turn"; },
    (c) => { out += c; }, new AbortController().signal);
  assert.equal(reason, "end_turn");
  assert.equal(sends, 2, "the repeated tool call must not be executed again");
  assert.match(out, /\[dots-acp\] Error: el asistente no respondió a los resultados de las herramientas/);
});

test("Muse new-chat selectors cover the sidebar \"+\" (English and Spanish labels) and its create menu", () => {
  const sel = selectorsFor("meta");
  assert.ok(sel.newChatButton.startsWith('button[data-testid="hatch-chat-compose"]:visible'), "verified live muse.ai new side chat button comes first");
  for (const label of ["New chat", "Nuevo chat", "New conversation"]) assert.ok(sel.newChatButton.includes(`[aria-label*="${label}" i]`), label);
  assert.match(sel.newChatButton, /:is\(nav, aside, \[role="navigation"\]\) :is\(button, a, \[role="button"\]\)\[aria-label="Create" i\]:visible/);
  assert.match(sel.newChatButton, /svg\[aria-label\*="plus" i\]/);
  assert.match(sel.newChatMenuItem, /\[role="menu"\] \[role="menuitem"\]:has-text\("New chat"\):visible/);
  assert.match(sel.sidebarToggle, /button:has-text\("Chats"\):visible/);
  // Every alternative is filtered to visible elements, so a hidden match never wins.
  for (const part of sel.newChatButton.split(/, (?![^(]*\))/)) assert.match(part, /:visible$/, part);
  assert.equal(selectorsFor("chatgpt").newChatButton, "", "the Dot has a single conversation");
});

test("Muse picks the chat entry when the new-chat button opens a create menu", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-menu-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, newChatMenu: true, initialMessages: 2,
    onNewChat: (state) => { state.messages = 0; state.url = "https://muse.ai/c/from-menu"; },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let url = "";
  await muse.runTurn("sess-menu", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    url = conv.url;
    return "end_turn";
  });
  assert.equal(url, "https://muse.ai/c/from-menu");
});

test("Muse can open a new chat by URL (opt-in) and refuses one that shows old messages", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-url-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = async (initialMessages: number, sessionId: string) => {
    const browser = createFakeBrowser({ backend: "meta", hasNewChatButton: false, initialMessages });
    const muse = createBackend("meta", {
      dataDir: root, profileDir: path.join(root, `meta-profile-${sessionId}`), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
      newChatUrl: "https://muse.ai/new",
      getContext: async () => browser.ctx,
      sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
    });
    let isolated: boolean | undefined;
    await muse.runTurn(sessionId, new AbortController().signal, async (conv) => { isolated = conv.isolated; return "end_turn"; });
    return { isolated, gotos: browser.states.flatMap((st) => st.gotoHistory) };
  };
  const empty = await run(0, "sess-empty");
  assert.equal(empty.isolated, true);
  assert.ok(empty.gotos.includes("https://muse.ai/new"));
  const shared = await run(4, "sess-shared");
  assert.equal(shared.isolated, false, "a page with old messages is the shared conversation");
});

test("Muse falls back to the new-chat keyboard shortcut when no button is visible", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-key-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keys: string[] = [];
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: false, initialMessages: 3,
    onKey: (state, key) => { keys.push(key); state.messages = 0; state.url = "https://muse.ai/c/from-key"; },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let url = "";
  await muse.runTurn("sess-key", new AbortController().signal, async (conv) => {
    assert.equal(conv.isolated, true);
    url = conv.url;
    return "end_turn";
  });
  assert.equal(url, "https://muse.ai/c/from-key");
  assert.deepEqual(keys, [selectorsFor("meta").newChatShortcut]);
});

test("Muse rejects the keyboard shortcut when the old history reappears after loading", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-key-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: false, initialMessages: 3,
    // The count drops to zero while the page re-renders, then the same old history comes back.
    onKey: (state) => { state.messages = 0; setTimeout(() => { state.messages = 3; }, 10); },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 60, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let isolated: boolean | undefined;
  await muse.runTurn("sess-key-reload", new AbortController().signal, async (conv) => {
    isolated = conv.isolated;
    return "end_turn";
  });
  assert.equal(isolated, false, "a transient empty count must not be taken as a new chat");
});

test("Muse rejects the keyboard shortcut when the message count cannot be read", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-key-counterr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: false, initialMessages: 3,
    // The old history is still there, but every count read now fails.
    onKey: (state) => { state.countFails = true; },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let isolated: boolean | undefined;
  await muse.runTurn("sess-key-counterr", new AbortController().signal, async (conv) => {
    isolated = conv.isolated;
    return "end_turn";
  });
  assert.equal(isolated, false, "a failed count read must not be taken as an empty new chat");
});

test("Muse clicks the exact hatch-chat-compose button before the fallback list", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-exact-muse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sel = selectorsFor("meta");
  assert.equal(sel.newChatButtonExact, 'button[data-testid="hatch-chat-compose"]:visible');
  const run = async (noExactButton: boolean, id: string) => {
    const browser = createFakeBrowser({
      backend: "meta", hasNewChatButton: true, noExactButton, initialMessages: 2,
      onNewChat: (state) => { state.messages = 0; state.url = `https://muse.ai/c/${id}`; },
    });
    const muse = createBackend("meta", {
      dataDir: root, profileDir: path.join(root, `meta-profile-${id}`), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
      getContext: async () => browser.ctx,
      sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
    });
    let isolated: boolean | undefined;
    await muse.runTurn(id, new AbortController().signal, async (conv) => { isolated = conv.isolated; return "end_turn"; });
    return { isolated, clicks: browser.states.flatMap((st) => st.clickedSelectors) };
  };
  const exact = await run(false, "exact");
  assert.equal(exact.isolated, true);
  assert.deepEqual(exact.clicks, [sel.newChatButtonExact]);
  const fallback = await run(true, "fallback");
  assert.equal(fallback.isolated, true);
  assert.deepEqual(fallback.clicks, [sel.newChatButton]);
});

test("Muse rejects the new-chat button when the old history comes back late", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-btn-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, initialMessages: 3,
    // The click empties the view, then the shared history renders again.
    onNewChat: (state) => { state.messages = 0; setTimeout(() => { state.messages = 3; }, 10); },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 60, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let isolated: boolean | undefined;
  await muse.runTurn("sess-btn-reload", new AbortController().signal, async (conv) => { isolated = conv.isolated; return "end_turn"; });
  assert.equal(isolated, false, "a button click that shows shared history is not an isolated chat");
});

test("Muse rejects the new-chat button when the message count cannot be read", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-btn-counterr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, initialMessages: 3,
    onNewChat: (state) => { state.url = "https://muse.ai/c/unreadable"; state.countFails = true; },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 30, newChatButtonWaitMs: 40, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let isolated: boolean | undefined;
  await muse.runTurn("sess-btn-counterr", new AbortController().signal, async (conv) => { isolated = conv.isolated; return "end_turn"; });
  assert.equal(isolated, false);
});

test("Muse waits for the new-chat button to hydrate instead of falling back to the shared chat", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-late-btn-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sel = selectorsFor("meta");
  const browser = createFakeBrowser({
    backend: "meta", hasNewChatButton: true, initialMessages: 2, buttonDelayMs: 300,
    onNewChat: (state) => { state.messages = 0; state.url = "https://muse.ai/c/late"; },
  });
  const muse = createBackend("meta", {
    dataDir: root, profileDir: path.join(root, "meta-profile"), newChatSettleMs: 30, newChatButtonWaitMs: 2_000, lockPollMs: 5,
    getContext: async () => browser.ctx,
    sendRaw: async (_page, _text, onDelta) => { onDelta("ok"); return "end_turn"; },
  });
  let isolated: boolean | undefined;
  await muse.runTurn("sess-late-btn", new AbortController().signal, async (conv) => { isolated = conv.isolated; return "end_turn"; });
  assert.equal(isolated, true, "a button that renders ~1 s after the composer must still be used");
  assert.deepEqual(browser.states.flatMap((st) => st.clickedSelectors), [sel.newChatButtonExact]);
});
