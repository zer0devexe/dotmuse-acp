import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runLogin } from "../login.js";
import { CDP_FILE } from "../shared-browser.js";

function makePage(url: string, opts: { bringToFrontError?: Error } = {}) {
  const events = new EventEmitter();
  const visited: string[] = [];
  let broughtToFront = 0;
  return {
    events,
    visited,
    get broughtToFront() { return broughtToFront; },
    page: {
      url: () => url,
      goto: async (target: string) => { visited.push(target); },
      bringToFront: async () => {
        broughtToFront++;
        if (opts.bringToFrontError) throw opts.bringToFrontError;
      },
      on: (event: string, fn: () => void) => { events.on(event, fn); },
    },
  };
}

function makeContext(pages: ReturnType<typeof makePage>[], newPageFactory?: () => ReturnType<typeof makePage>) {
  const ctxEvents = new EventEmitter();
  const browserEvents = new EventEmitter();
  const created: ReturnType<typeof makePage>[] = [];
  const ctx = {
    pages: () => pages.map((p) => p.page),
    newPage: async () => {
      const p = newPageFactory ? newPageFactory() : makePage("about:blank");
      created.push(p);
      return p.page;
    },
    on: (event: string, fn: () => void) => { ctxEvents.on(event, fn); },
    browser: () => ({ on: (event: string, fn: () => void) => { browserEvents.on(event, fn); } }),
  };
  return { ctx: ctx as any, ctxEvents, browserEvents, created };
}

test("runLogin reuses a freshly launched blank tab, navigates and closes cleanly on tab close", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-login-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profileDir, CDP_FILE), JSON.stringify({ headless: false, visible: true }));

  const blank = makePage("about:blank");
  const { ctx, created } = makeContext([blank]);
  const getCalls: Array<[boolean | undefined, boolean | undefined]> = [];
  let closed = 0;
  const stderr = t.mock.method(console, "error", () => {});

  const running = runLogin({
    profileDir,
    url: "https://chatgpt.example/login",
    getContext: async (headless?: boolean, visible?: boolean) => {
      getCalls.push([headless, visible]);
      return ctx;
    },
    closeContext: async () => { closed++; },
  });

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(getCalls, [[false, true]]);
  assert.equal(created.length, 0, "should reuse the single about:blank page");
  assert.deepEqual(blank.visited, ["https://chatgpt.example/login"]);
  assert.equal(blank.broughtToFront, 1);
  assert.equal(closed, 0, "must wait for the user to close the tab");

  blank.events.emit("close");
  await running;
  assert.equal(closed, 1);
  const logs = stderr.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
  assert.doesNotMatch(logs, /modo oculto\/headless/);
  assert.match(logs, /Sesión guardada/);
});

test("runLogin opens a new tab instead of hijacking an active tab and warns when attached to a hidden shared browser", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-login-hidden-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profileDir, CDP_FILE), JSON.stringify({ headless: false, visible: false }));

  const activeTab = makePage("https://chatgpt.com/dots/home");
  const loginTab = makePage("about:blank", { bringToFrontError: new Error("focus denied") });
  const { ctx, browserEvents, created } = makeContext([activeTab], () => loginTab);
  let closed = 0;
  const stderr = t.mock.method(console, "error", () => {});

  const running = runLogin({
    profileDir,
    url: "https://muse.example/",
    getContext: async () => ctx,
    closeContext: async () => { closed++; },
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(activeTab.visited.length, 0, "must never navigate an existing non-blank tab");
  assert.equal(created.length, 1);
  assert.deepEqual(loginTab.visited, ["https://muse.example/"]);
  assert.equal(loginTab.broughtToFront, 1, "bringToFront error must be ignored");

  browserEvents.emit("disconnected");
  await running;
  assert.equal(closed, 1);
  const logs = stderr.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
  assert.match(logs, /modo oculto\/headless/);
});

test("runLogin tolerates missing/corrupt CDP metadata and resolves when the context closes", async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-login-corrupt-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profileDir, CDP_FILE), "{corrupt");

  const p1 = makePage("about:blank");
  const p2 = makePage("about:blank");
  const loginTab = makePage("about:blank");
  const { ctx, ctxEvents, created } = makeContext([p1, p2], () => loginTab);
  let closed = 0;
  t.mock.method(console, "error", () => {});

  const running = runLogin({
    profileDir,
    url: "https://chatgpt.example/",
    getContext: async () => ctx,
    closeContext: async () => { closed++; },
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(created.length, 1, "with multiple open tabs, opens a fresh login tab");
  ctxEvents.emit("close");
  await running;
  assert.equal(closed, 1);
});
