import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { agentLoop, type Session } from "../agent.js";
import { createBackend, looksLikePendingReply, parseMs, redactUrl } from "../browser.js";
import { selectorsFor } from "../selectors.js";
import { Daemon } from "../mcp/daemon.js";
import { ToolSessionClient } from "../mcp/client.js";
import type { ToolActivity } from "../mcp/tool-sessions.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type MockDomMessage = {
  role: "user" | "assistant";
  id: string;
  text: string;
};

/**
 * Lightweight mocked Playwright Page that supports the DOM queries used by `sendAndStreamNow`
 * (history settle, composer typing/sending, countMine, repliesAfter, busyAfter, stopButton).
 */
function createStreamableFakeBrowser(kind: "chatgpt" | "meta" = "chatgpt") {
  const sel = selectorsFor(kind);
  const messages: MockDomMessage[] = [
    { role: "assistant", id: "old-0", text: "Historial previo" },
  ];
  let url = "https://chatgpt.com/dots/home";
  let composerText = "";
  let busyVisible = false;
  let stopVisible = false;
  let closed = false;
  let onUserSent: ((text: string) => void) | undefined;
  let composerClickFails = 0;
  let composerClicks = 0;
  let focused = false;
  let onComposerClick: (() => void) | undefined;
  // Replies the server has but the live view never painted (shown only after a reload).
  const hidden: MockDomMessage[] = [];
  let reloads = 0;
  let reloadHook: (() => Promise<void> | void) | undefined;
  let reloadLosesMine = false;

  const norm = (t: string) => t.replace(/\s+/g, " ").trim();

  const pageMock: any = {
    url: () => url,
    isClosed: () => closed,
    on: () => {},
    close: async () => { closed = true; },
    goto: async (target: string) => { url = target; },
    reload: async () => {
      reloads++;
      if (reloadHook) await reloadHook();
      if (reloadLosesMine) { messages.splice(0); return; }
      messages.push(...hidden.splice(0));
    },
    waitForTimeout: (ms: number) => sleep(ms),
    waitForSelector: async (selector: string) => {
      if (selector === sel.loginButton) return new Promise(() => {});
      return {};
    },
    keyboard: {
      press: async (key: string) => {
        if (key === "Delete") composerText = "";
        if (key === "Enter" && composerText.trim()) {
          const sent = composerText;
          composerText = "";
          messages.push({ role: "user", id: `u-${messages.length}`, text: sent });
          onUserSent?.(sent);
        }
      },
      insertText: async (text: string) => {
        assert.ok(focused);
        composerText += text;
      },
    },
    locator: (selector: string) => {
      const loc: any = {
        first: () => loc,
        count: async () => {
          if (selector === sel.assistantMessage) return messages.filter((m) => m.role === "assistant").length;
          if (selector === sel.userMessage) return messages.filter((m) => m.role === "user").length;
          return 0;
        },
        isVisible: async () => {
          if (selector === sel.composer) return true;
          if (selector === sel.stopButton) return stopVisible;
          return false;
        },
        isEnabled: async () => {
          if (selector === sel.sendButton) return composerText.trim().length > 0;
          return true;
        },
        focus: async () => { if (selector === sel.composer) focused = true; },
        click: async (o?: any) => {
          if (selector === sel.composer) {
            composerClicks++;
            onComposerClick?.();
            if (composerClickFails > 0 && !o?.force) { composerClickFails--; throw new Error("locator.click: Timeout 30000ms exceeded."); }
            if (!o?.force) focused = true;
          }
          if (selector === sel.sendButton && composerText.trim()) {
            const sent = composerText;
            composerText = "";
            messages.push({ role: "user", id: `u-${messages.length}`, text: sent });
            onUserSent?.(sent);
          }
          if (selector === sel.stopButton) {
            stopVisible = false;
            busyVisible = false;
          }
        },
        evaluate: async () => {
          if (selector === sel.composer) return composerText;
          return "";
        },
      };
      return loc;
    },
    evaluate: async (_fn: unknown, arg: any) => {
      // 1) Initial `seen` list of assistant message ids.
      if (arg === sel.assistantMessage) {
        return messages
          .filter((m) => m.role === "assistant")
          .map((m, i) => m.id || `old${i}`);
      }
      // 2) `repliesAfter(page, sent)`
      if (arg && typeof arg === "object" && "msg" in arg && "self" in arg && "sent" in arg) {
        const want = norm(arg.sent).slice(0, 200);
        let anchorIdx = -1;
        for (let i = 0; i < messages.length; i++) {
          if (messages[i].role === "user" && norm(messages[i].text).includes(want)) anchorIdx = i;
        }
        if (anchorIdx < 0) return [];
        return messages
          .slice(anchorIdx + 1)
          .filter((m) => m.role === "assistant")
          .map((m) => ({ id: m.id, text: m.text }));
      }
      // 3) `busyAfter(page, sent)`
      if (arg && typeof arg === "object" && "busy" in arg && "self" in arg && "sent" in arg) {
        const want = norm(arg.sent).slice(0, 200);
        const hasAnchor = messages.some((m) => m.role === "user" && norm(m.text).includes(want));
        return hasAnchor && busyVisible;
      }
      // 4) `countMine(page, sent)`
      if (arg && typeof arg === "object" && "self" in arg && "sent" in arg) {
        const want = norm(arg.sent).slice(0, 200);
        return messages.filter((m) => m.role === "user" && norm(m.text).includes(want)).length;
      }
      return [];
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
    setBusy: (v: boolean) => { busyVisible = v; },
    setStop: (v: boolean) => { stopVisible = v; },
    pushAssistant: (id: string, text: string) => {
      const existing = messages.find((m) => m.role === "assistant" && m.id === id);
      if (existing) existing.text = text;
      else messages.push({ role: "assistant", id, text });
    },
    onSent: (fn: (text: string) => void) => { onUserSent = fn; },
    pushHiddenAssistant: (id: string, text: string) => { hidden.push({ role: "assistant", id, text }); },
    reloads: () => reloads,
    onReload: (fn: () => Promise<void> | void) => { reloadHook = fn; },
    reloadLosesMine: () => { reloadLosesMine = true; },
    failComposerClicks: (n: number) => { composerClickFails = n; },
    composerClicks: () => composerClicks,
    onComposerClick: (fn: () => void) => { onComposerClick = fn; },
    userCount: () => messages.filter((m) => m.role === "user").length,
  };
}

test("looksLikePendingReply matches preambles and trailing colons without false positives", () => {
  const pending = [
    "Voy a comprobar si el conector ya permite leer el README en esa sesión.",
    "Voy a comprobar…",
    "Perfecto, voy a revisar el repositorio ahora.",
    "Compruebo el README en un segundo.",
    "Lo compruebo ahora mismo.",
    "Déjame comprobar el archivo.",
    "Dejame ver qué contiene el directorio.",
    "Permíteme revisar los logs.",
    "Aquí tienes lo que voy a mirar:",
    "Revisando el repositorio:\n",
    "Un momento.",
    "Revisando los archivos del proyecto...",
    "He leído package.json. Ahora voy a ejecutar los tests.",
    "Let me check the README in this session.",
    "I'll check that right now.",
    "Checking the file now...",
    "Hold on.",
  ];
  for (const sample of pending) {
    assert.equal(looksLikePendingReply(sample), true, `Expected pending=true for: ${JSON.stringify(sample)}`);
  }

  const complete = [
    "",
    "   ",
    "Sí, el conector ya permite leer el README. Aquí está el resumen.",
    "El archivo README.md tiene 212 líneas y explica cómo configurar dots-acp.",
    "Listo, ya he comprobado el archivo y todo está correcto.",
    "Ya lo comprobé y funciona bien.",
    "Si quieres, puedo comprobar también los tests.",
    "He terminado de revisar el código.",
    "Listo, el README dice:\n- punto 1\n- punto 2",
    "Done! All 40 tests passed.",
  ];
  for (const sample of complete) {
    assert.equal(looksLikePendingReply(sample), false, `Expected pending=false for: ${JSON.stringify(sample)}`);
  }
});

test("parseMs parses non-negative numbers and falls back on missing or invalid values", () => {
  assert.equal(parseMs("1500", 4000), 1500);
  assert.equal(parseMs("0", 4000), 0);
  assert.equal(parseMs(undefined, 4000), 4000);
  assert.equal(parseMs("", 4000), 4000);
  assert.equal(parseMs("  ", 4000), 4000);
  assert.equal(parseMs("-50", 4000), 4000);
  assert.equal(parseMs("abc", 4000), 4000);
});

test("post-indicator grace period keeps turn open when a new message or indicator arrives before settleMs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-grace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createStreamableFakeBrowser();
  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 120,
    continuationMs: 300,
    quietMs: 300,
    pollIntervalMs: 15,
  });

  let now = Date.now();
  let elapsed = 0;
  let sent = false;
  t.mock.method(Date, "now", () => now);
  const wait = fake.page.waitForTimeout;
  fake.page.waitForTimeout = async (ms) => {
    if (!sent) return wait(ms);
    now += ms;
    elapsed += ms;
    // Advance the DOM at poll boundaries so each indicator transition is observed.
    switch (elapsed) {
      case 30:
        fake.pushAssistant("m1", "Primera parte.");
        fake.setBusy(false);
        break;
      case 90:
        fake.setBusy(true);
        break;
      case 135:
        fake.pushAssistant("m2", "Segunda parte completa.");
        fake.setBusy(false);
        break;
    }
  };
  fake.onSent(() => {
    sent = true;
    fake.setBusy(true);
  });

  let received = "";
  const reason = await dot.runTurn("sess-grace", new AbortController().signal, (conv) =>
    conv.send("Hola", (chunk) => { received += chunk; }, new AbortController().signal),
  );

  assert.equal(reason, "end_turn");
  assert.equal(received, "Primera parte.\n\nSegunda parte completa.");
  assert.equal(elapsed, 135 + 120);
});

test("continuation heuristic extends wait after 'Voy a comprobar…' and trailing ':' even after indicator disappears", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cont-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fake = createStreamableFakeBrowser();
  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 70,
    continuationMs: 320,
    quietMs: 320,
    pollIntervalMs: 15,
  });

  // Case 1: Real log scenario — Dot says "Voy a comprobar..." and indicator vanishes,
  // then the real answer arrives after > settleMs (160ms > 70ms) without any indicator.
  let finalReplyAt = 0;
  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      fake.pushAssistant("m1", "Voy a comprobar si el conector ya permite leer el README en esa sesión.");
      fake.setBusy(false);
    }, 20);
    setTimeout(() => {
      finalReplyAt = Date.now();
      fake.pushAssistant("m2", "Sí, el conector funciona y pude leer el README.");
    }, 180);
  });

  let received1 = "";
  const reason1 = await dot.runTurn("sess-cont-1", new AbortController().signal, (conv) =>
    conv.send("Comprueba el README", (chunk) => { received1 += chunk; }, new AbortController().signal),
  );
  const elapsedAfterFinal = Date.now() - finalReplyAt;

  assert.equal(reason1, "end_turn");
  assert.equal(
    received1,
    "Voy a comprobar si el conector ya permite leer el README en esa sesión.\n\nSí, el conector funciona y pude leer el README.",
  );
  // Once the non-pending final message arrived, it should settle in ~settleMs (not another full continuationMs).
  assert.ok(elapsedAfterFinal < 260, `Expected turn to settle promptly after final reply, took ${elapsedAfterFinal}ms`);

  // Case 2: Trailing colon ":" extends wait past settleMs.
  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      fake.pushAssistant("m3", "Revisando estos archivos:");
      fake.setBusy(false);
    }, 20);
    setTimeout(() => {
      fake.pushAssistant("m4", "Encontré README.md y package.json.");
    }, 170);
  });

  let received2 = "";
  const reason2 = await dot.runTurn("sess-cont-2", new AbortController().signal, (conv) =>
    conv.send("Lista los archivos", (chunk) => { received2 += chunk; }, new AbortController().signal),
  );
  assert.equal(reason2, "end_turn");
  assert.equal(received2, "Revisando estos archivos:\n\nEncontré README.md y package.json.");
});

test("MCP tool activity from daemon holds turn open while active and for mcpToolQuietMs after completion", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-hold-"));
  const cwd = path.join(root, "proj");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(cwd);
  fs.mkdirSync(stateDir);
  const daemon = new Daemon({
    token: "pub-tok",
    ipcToken: "ipc-tok",
    stateDir,
    mcpPort: 0,
    ipcPort: 0,
    permissionTimeoutMs: 5000,
  });
  const { mcpPort, ipcPort } = await daemon.start();
  t.after(async () => {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const rpc = async (method: string, params: object) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp/pub-tok`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    return (await res.json()).result;
  };
  const register = async (sessionId: string) => {
    const res = await fetch(`http://127.0.0.1:${ipcPort}/tools/register`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ipc-tok" },
      body: JSON.stringify({ sessionId, cwd }),
      signal: AbortSignal.timeout(5000),
    });
    const { registrationId, toolToken } = (await res.json()) as { registrationId: string; toolToken: string };
    return new ToolSessionClient("ipc-tok", { sessionId, registrationId }, toolToken, ipcPort);
  };

  const fake = createStreamableFakeBrowser();
  // Set continuationMs = settleMs = 60ms so ONLY the MCP activity signal keeps the turn open.
  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 60,
    continuationMs: 60,
    quietMs: 60,
    mcpToolQuietMs: 220,
    pollIntervalMs: 15,
  });

  const sessionId = "sess-mcp-hold";
  const client = await register(sessionId);
  const pollStop = new AbortController();
  let pendingToolId = "";
  let toolStartedResolve!: () => void;
  const toolStarted = new Promise<void>((r) => (toolStartedResolve = r));

  const polling = (async () => {
    while (!pollStop.signal.aborted) {
      const events = await client.poll(pollStop.signal);
      for (const ev of events) {
        if (ev.type === "started") {
          pendingToolId = ev.toolCallId;
          toolStartedResolve();
        }
      }
    }
  })().catch(() => {});

  const toolActivity = async (refresh = false): Promise<ToolActivity> =>
    refresh ? client.status(pollStop.signal) : client.activity;

  let mcpCallPromise!: Promise<any>;

  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      // Non-pending text + indicator vanishes after being observed.
      fake.pushAssistant("m1", "Ok.");
      fake.setBusy(false);
    }, 30);
    // Start an MCP tool call (requires permission, so it stays active until we approve).
    setTimeout(() => {
      mcpCallPromise = rpc("tools/call", {
        name: "write_file",
        arguments: { toolToken: client.toolToken, path: "result.txt", content: "ok" },
      });
    }, 45);
  });

  let received = "";
  let turnDone = false;
  const turnPromise = dot.runTurn(sessionId, new AbortController().signal, (conv) =>
    conv.send("Escribe result.txt", (chunk) => { received += chunk; }, new AbortController().signal, { toolActivity }),
  ).then((res) => {
    turnDone = true;
    return res;
  });

  await toolStarted;
  // Wait 180ms (3x settleMs) while tool is still waiting for permission -> turn MUST remain open.
  await sleep(180);
  assert.equal(turnDone, false, "Turn must not finish while an MCP tool call is active");

  // Approve the tool call so it completes.
  assert.equal(await client.decide(pendingToolId, true, new AbortController().signal), true);
  const toolRes = await mcpCallPromise;
  assert.equal(toolRes.isError, undefined);
  const toolFinishedAt = Date.now();

  // Wait 110ms after tool finished (> settleMs, < mcpToolQuietMs) -> turn MUST still remain open!
  await sleep(110);
  assert.equal(turnDone, false, "Turn must remain open during post-tool mcpToolQuietMs window");

  // Now the Dot posts its real final response after receiving the tool result.
  fake.pushAssistant("m2", "He escrito result.txt correctamente.");

  const reason = await turnPromise;
  const afterToolMs = Date.now() - toolFinishedAt;
  pollStop.abort();
  await polling;
  await client.unregister();

  assert.equal(reason, "end_turn");
  assert.ok(afterToolMs >= 200, `Expected turn to wait at least mcpToolQuietMs after tool finish, waited ${afterToolMs}ms`);
  assert.equal(received, "Ok.\n\nHe escrito result.txt correctamente.");
  assert.equal(fs.readFileSync(path.join(cwd, "result.txt"), "utf8"), "ok");
});

test("live /tools/status confirmation prevents closing when an MCP call starts before poll delivers it", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-race-"));
  const cwd = path.join(root, "proj");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(cwd);
  fs.mkdirSync(stateDir);
  const daemon = new Daemon({
    token: "pub-tok",
    ipcToken: "ipc-tok",
    stateDir,
    mcpPort: 0,
    ipcPort: 0,
    permissionTimeoutMs: 5000,
  });
  const { mcpPort, ipcPort } = await daemon.start();
  t.after(async () => {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const rpc = async (method: string, params: object) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp/pub-tok`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    return (await res.json()).result;
  };
  const register = async (sessionId: string) => {
    const res = await fetch(`http://127.0.0.1:${ipcPort}/tools/register`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ipc-tok" },
      body: JSON.stringify({ sessionId, cwd }),
      signal: AbortSignal.timeout(5000),
    });
    const { registrationId, toolToken } = (await res.json()) as { registrationId: string; toolToken: string };
    return new ToolSessionClient("ipc-tok", { sessionId, registrationId }, toolToken, ipcPort);
  };

  const fake = createStreamableFakeBrowser();
  const dot = createBackend("chatgpt", {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs: 5_000,
    settleMs: 70,
    continuationMs: 70,
    quietMs: 70,
    mcpToolQuietMs: 120,
    pollIntervalMs: 15,
  });

  const sessionId = "sess-mcp-race";
  const client = await register(sessionId);

  // Intentionally do NOT poll yet so `client.activity` stays stale ({ activeCalls: 0, lastCallAt: null }).
  // Only `toolActivity(true)` (live `/tools/status`) reveals the active call!
  let statusChecks = 0;
  const toolActivity = async (refresh = false): Promise<ToolActivity> => {
    if (!refresh) return client.activity;
    statusChecks++;
    return client.status();
  };

  let mcpCallPromise!: Promise<any>;
  fake.onSent(() => {
    fake.setBusy(true);
    setTimeout(() => {
      fake.pushAssistant("m1", "Ok.");
      fake.setBusy(false);
    }, 30);
    setTimeout(() => {
      mcpCallPromise = rpc("tools/call", {
        name: "write_file",
        arguments: { toolToken: client.toolToken, path: "race.txt", content: "caught" },
      });
    }, 50);
  });

  let received = "";
  let turnDone = false;
  const turnPromise = dot.runTurn(sessionId, new AbortController().signal, (conv) =>
    conv.send("Haz el cambio", (chunk) => { received += chunk; }, new AbortController().signal, { toolActivity }),
  ).then((res) => {
    turnDone = true;
    return res;
  });

  // Wait past settleMs (140ms > 70ms): live /tools/status must have caught the active call and kept turn open!
  // Poll instead of a fixed sleep: slow CI runners (macOS) may not reach the check within 140ms.
  await sleep(140);
  for (const deadline = Date.now() + 3000; statusChecks < 1 && !turnDone && Date.now() < deadline; ) await sleep(10);
  assert.equal(turnDone, false, "Turn must stay open after live /tools/status detects active MCP call");
  assert.ok(statusChecks >= 1, "Expected live /tools/status check before closing turn");

  // Now drain the started event, approve it, and emit the Dot's final message.
  const events = await client.poll(new AbortController().signal);
  const started = events.find((e) => e.type === "started");
  assert.ok(started, "Expected started event for write_file");
  assert.equal(await client.decide(started.toolCallId, true, new AbortController().signal), true);
  await mcpCallPromise;
  fake.pushAssistant("m2", "Cambio aplicado en race.txt.");

  const reason = await turnPromise;
  await client.unregister();

  assert.equal(reason, "end_turn");
  assert.equal(received, "Ok.\n\nCambio aplicado en race.txt.");
});

function quickBackend(fake: ReturnType<typeof createStreamableFakeBrowser>, root: string, responseTimeoutMs = 5_000, stallReloadMs = 60_000, kind: "chatgpt" | "meta" = "chatgpt") {
  return createBackend(kind, {
    dataDir: root,
    profileDir: path.join(root, "profile"),
    getContext: async () => fake.ctx,
    responseTimeoutMs,
    settleMs: 40,
    continuationMs: 60,
    quietMs: 60,
    pollIntervalMs: 10,
    stallReloadMs,
    ...(kind === "meta" ? { newChatButtonWaitMs: 20, newChatSettleMs: 10 } : {}),
  });
}

test("a reply the live view never painted is found by reloading once, without resending", async (t) => {
  // Live bug: Muse answered the first message of a /thread/new chat, but the tab did not show it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-stall-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 5_000, 100, "meta");
  fake.onSent(() => fake.pushHiddenAssistant("h1", "OK"));
  let received = "";
  const started = Date.now();
  const reason = await dot.runTurn("sess-stall", new AbortController().signal, (conv) =>
    conv.send("Hola, responde solo OK", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "OK");
  assert.equal(fake.reloads(), 1);
  assert.equal(fake.userCount(), 1, "no duplicate message");
  assert.ok(Date.now() - started < 3_000, "does not wait for the response timeout");
});

test("at the response timeout a reload that reveals the reply prevents the resend", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-timeout-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 200, 60_000, "meta");
  fake.onSent(() => fake.pushHiddenAssistant("h2", "Respuesta oculta."));
  let received = "";
  const reason = await dot.runTurn("sess-timeout-reload", new AbortController().signal, (conv) =>
    conv.send("Primer mensaje", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "Respuesta oculta.");
  assert.equal(fake.userCount(), 1);
});

test("ChatGPT/Dot never reloads on a stall: it resends after the timeout instead", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-noreload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root, 300, 50, "chatgpt");
  let sends = 0;
  fake.onSent(() => { if (++sends === 2) fake.pushAssistant("r1", "Tras reenvío."); else fake.pushHiddenAssistant("h3", "x"); });
  let received = "";
  const reason = await dot.runTurn("sess-noreload", new AbortController().signal, (conv) =>
    conv.send("Hola", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(fake.reloads(), 0, "ChatGPT must not reload");
  assert.equal(received, "Tras reenvío.");
});

test("aborting during the Muse stall reload cancels the turn promptly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-abort-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 5_000, 50, "meta");
  const ac = new AbortController();
  fake.onReload(() => { ac.abort(); return new Promise(() => {}); });
  const started = Date.now();
  const reason = await dot.runTurn("sess-abort-reload", ac.signal, (conv) => conv.send("Hola", () => {}, ac.signal));
  assert.equal(reason, "cancelled");
  assert.equal(fake.reloads(), 1);
  assert.equal(fake.userCount(), 1, "nothing resent after abort");
  assert.ok(Date.now() - started < 3_000);
});

test("Muse does not resend when the tab cannot be read back after the timeout reload", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-unread-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 200, 60_000, "meta");
  fake.reloadLosesMine();
  let sends = 0;
  fake.onSent(() => { sends++; });
  await assert.rejects(
    dot.runTurn("sess-unread", new AbortController().signal, (conv) => conv.send("Hola", () => {}, new AbortController().signal)),
    /no se pudo releer/,
  );
  assert.equal(sends, 1, "no resend");
});

test("Muse does not resend at the timeout when the early stall reload could not read the tab", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-early-unread-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 400, 50, "meta");
  fake.reloadLosesMine();
  let sends = 0;
  fake.onSent(() => { sends++; });
  await assert.rejects(
    dot.runTurn("sess-early-unread", new AbortController().signal, (conv) => conv.send("Hola", () => {}, new AbortController().signal)),
    /no se pudo releer/,
  );
  assert.equal(fake.reloads(), 1, "only the early reload ran");
  assert.equal(sends, 1, "no resend");
});

test("Muse re-checks tool activity after the timeout reload before resending", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser("meta");
  const dot = quickBackend(fake, root, 200, 60_000, "meta");
  let sends = 0;
  fake.onSent(() => { sends++; });
  let busy = false;
  fake.onReload(() => { busy = true; setTimeout(() => { busy = false; fake.pushAssistant("t1", "Hecho."); }, 100); });
  let received = "";
  const reason = await dot.runTurn("sess-tools-reload", new AbortController().signal, (conv) =>
    conv.send("Hola", (c) => { received += c; }, new AbortController().signal, {
      toolActivity: async (): Promise<ToolActivity> => ({ activeCalls: busy ? 1 : 0, lastCallAt: null }),
    }),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "Hecho.");
  assert.equal(sends, 1, "no resend while a tool was running");
});

test("redactUrl keeps only host and a truncated thread id", () => {
  assert.equal(redactUrl("https://www.meta.ai/thread/0123456789abcdef-secret?x=1"), "www.meta.ai …01234567");
  assert.equal(redactUrl("nope"), "url?");
});

test("composer click blocked by an overlay focuses the editor directly and still sends", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-click-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  fake.failComposerClicks(1);
  const dot = quickBackend(fake, root);
  fake.onSent(() => setTimeout(() => fake.pushAssistant("c1", "Hecho."), 10));
  let received = "";
  const reason = await dot.runTurn("sess-click", new AbortController().signal, (conv) =>
    conv.send("Hola overlay", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(received, "Hecho.");
  assert.equal(fake.composerClicks(), 1);
});

test("on response timeout the message is resent once and the late reply is used", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-resend-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root, 300);
  let sends = 0;
  fake.onSent(() => { if (++sends === 2) setTimeout(() => fake.pushAssistant("r1", "Respuesta tras reenvío."), 10); });
  let received = "";
  const reason = await dot.runTurn("sess-resend", new AbortController().signal, (conv) =>
    conv.send("Resultados de herramientas", (c) => { received += c; }, new AbortController().signal),
  );
  assert.equal(reason, "end_turn");
  assert.equal(sends, 2);
  assert.equal(received, "Respuesta tras reenvío.");
});

test("on response timeout with no reply even after resending, the turn fails with a clear error", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-resend-fail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root, 200);
  await assert.rejects(
    dot.runTurn("sess-resend-fail", new AbortController().signal, (conv) =>
      conv.send("Nadie contesta", () => {}, new AbortController().signal),
    ),
    /timeout esperando respuesta/,
  );
  assert.equal(fake.userCount(), 2);
});

test("a reply arriving while the resend is being prepared prevents a second send", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-resend-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root, 120);
  fake.onComposerClick(() => {
    if (fake.composerClicks() === 2) fake.pushAssistant("late", "Llegó la primera respuesta.");
  });
  const signal = new AbortController().signal;
  let received = "";
  assert.equal(await dot.runTurn("sess-late", signal, (conv) =>
    conv.send("Una sola vez", (chunk) => { received += chunk; }, signal),
  ), "end_turn");
  assert.equal(fake.userCount(), 1);
  assert.equal(received, "Llegó la primera respuesta.");
});

test("response timeout during generation does not resend or flush a partial tool block", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-resend-busy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const partial of ["", '```tool\n{"name":"read_file","path":"partial"}\n```']) {
    const fake = createStreamableFakeBrowser();
    const dot = quickBackend(fake, root, 120);
    fake.onSent(() => {
      fake.setBusy(true);
      if (partial) fake.pushAssistant("partial", partial);
    });
    const signal = new AbortController().signal;
    let received = "";
    await assert.rejects(dot.runTurn("sess-busy", signal, (conv) =>
      conv.send("Espera la respuesta", (chunk) => { received += chunk; }, signal),
    ), /timeout esperando respuesta/);
    assert.equal(fake.userCount(), 1);
    assert.equal(received, "");
  }
});

test("cancellation during resend preparation leaves the original send as the only send", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-resend-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root, 120);
  const controller = new AbortController();
  fake.onComposerClick(() => {
    if (fake.composerClicks() === 2) controller.abort();
  });
  assert.equal(await dot.runTurn("sess-cancel-resend", controller.signal, (conv) =>
    conv.send("Cancela antes del reenvío", () => {}, controller.signal),
  ), "cancelled");
  assert.equal(fake.userCount(), 1);
});

test("flushes a complete correction when the DOM rewrites text already streamed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-rewrite-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root);
  fake.onSent(() => fake.pushAssistant("reply", "Consulta README para los pasos."));
  const signal = new AbortController().signal;
  const chunks: string[] = [];
  const finalReply = "Consulta [README](https://example.com/readme) para los pasos.";
  const reason = await dot.runTurn("sess-rewrite", signal, (conv) =>
    conv.send("¿Dónde están los pasos?", (chunk) => {
      chunks.push(chunk);
      if (chunks.length === 1) fake.pushAssistant("reply", finalReply);
    }, signal),
  );
  assert.equal(reason, "end_turn");
  assert.deepEqual(chunks, ["Consulta README para los pasos.", `\n\n${finalReply}`]);
});

test("agentLoop skips a provisional tool call withdrawn by a DOM rewrite", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-withdrawn-tool-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = createStreamableFakeBrowser();
  const dot = quickBackend(fake, root);
  const provisionalReply = 'Voy a escribir el archivo.\n{"name":"write_file","path":"withdrawn.txt","content":"provisional"}';
  const finalReply = "El archivo queda como está.";
  fake.onSent(() => {
    if (fake.userCount() === 1) fake.pushAssistant("reply", provisionalReply);
    else fake.pushAssistant("unexpected-follow-up", "Listo.");
  });
  const signal = new AbortController().signal;
  const session: Session = {
    assistant: "dot", busy: Promise.resolve(), cwd: root, primed: new Set(["dot"]), alwaysAllow: new Set(),
  };
  const requests: string[] = [];
  const updates: string[] = [];
  const client = {
    notify: (_method: string, event: { update: { sessionUpdate: string } }) => {
      updates.push(event.update.sessionUpdate);
    },
    request: async (method: string) => {
      requests.push(method);
      return { outcome: { outcome: "selected", optionId: "reject" } };
    },
  };
  let output = "";
  const reason = await dot.runTurn("sess-withdrawn-tool", signal, (conv) =>
    agentLoop(client, "sess-withdrawn-tool", session, "dot", "Revisa el archivo",
      (text, onDelta, opts) => conv.send(text, onDelta, signal, opts),
      (chunk) => {
        if (!output) fake.pushAssistant("reply", finalReply);
        output += chunk;
      }, signal),
  );
  assert.equal(reason, "end_turn");
  assert.deepEqual(requests, []);
  assert.deepEqual(updates, []);
  assert.equal(fake.userCount(), 1);
  assert.match(output, /^Voy a escribir el archivo\./);
  assert.ok(output.endsWith(finalReply));
});
