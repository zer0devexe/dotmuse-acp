import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachSharedBrowser,
  sharedBrowserArgs,
  liveClients,
  CDP_FILE,
  CLIENTS_DIR,
  type SharedBrowserDeps,
  type SharedBrowserOptions,
} from "../shared-browser.js";

const PORT = 9555;

/** Simulated Chromium "world": spawned browsers write DevToolsActivePort; connect works while alive. */
function fakeWorld(opts: { exitOnSpawn?: boolean; spawnDelayMs?: number; viaHttp?: boolean; portTaken?: boolean } = {}) {
  const alive = new Set<string>();
  /** What answers on http://127.0.0.1:PORT/json/version. */
  let listening: string | null = opts.portTaken ? `ws://127.0.0.1:${PORT}/devtools/browser/squatter` : null;
  const spawns: string[][] = [];
  const closedViaCdp: string[] = [];
  let n = 0;
  const makeBrowser = (ws: string) => {
    const listeners: Array<() => void> = [];
    let connected = true;
    const ctx = { pages: () => [] };
    const browser = {
      contexts: () => [ctx],
      newContext: async () => ctx,
      isConnected: () => connected,
      on: (ev: string, fn: () => void) => { if (ev === "disconnected") listeners.push(fn); },
      close: async () => { if (!connected) return; connected = false; listeners.forEach((f) => f()); },
      newBrowserCDPSession: async () => ({
        send: async (method: string) => {
          if (method === "Browser.close") { alive.delete(ws); closedViaCdp.push(ws); if (listening === ws) listening = null; }
        },
      }),
    };
    return browser;
  };
  const deps: SharedBrowserDeps = {
    executablePath: () => "/fake/chromium",
    spawnBrowser(_exe, args) {
      spawns.push(args);
      const dir = args.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
      const id = `fake-${++n}`;
      let exited = false;
      if (opts.exitOnSpawn) exited = true;
      else setTimeout(() => {
        const ws = `ws://127.0.0.1:${PORT}/devtools/browser/${id}`;
        if (!opts.viaHttp) fs.writeFileSync(path.join(dir, "DevToolsActivePort"), `${PORT}\n/devtools/browser/${id}`);
        listening = ws;
        alive.add(ws);
      }, opts.spawnDelayMs ?? 5);
      return { pid: process.pid, exited: new Promise(() => {}), hasExited: () => exited, kill: () => { exited = true; } };
    },
    async connect(ws) {
      await new Promise((r) => setTimeout(r, 2));
      if (!alive.has(ws)) throw new Error("ECONNREFUSED");
      return makeBrowser(ws) as any;
    },
    async probeCdp(port) {
      return port === PORT ? listening : null;
    },
  };
  return { deps, alive, spawns, closedViaCdp };
}

function tmpProfile(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-shared-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "profile");
}

const baseOpts = (profileDir: string, deps: SharedBrowserDeps): SharedBrowserOptions => ({
  profileDir, port: PORT, windowClass: "dots-acp", pollMs: 5, connectTimeoutMs: 50, launchTimeoutMs: 1_000, deps,
});

test("launches a detached browser once and records its CDP endpoint", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const a = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(a.launched, true);
  assert.equal(w.spawns.length, 1);
  const info = JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8"));
  assert.equal(info.port, PORT);
  assert.equal(info.detached, true);
  assert.match(info.ws, /^ws:\/\/127\.0\.0\.1:9555\/devtools\/browser\/fake-1$/);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(profileDir, CDP_FILE)).mode & 0o777, 0o600);

  const b = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(b.launched, false);
  assert.equal(w.spawns.length, 1, "second process attaches instead of launching");
  assert.equal(liveClients(profileDir).length, 2);
  await b.release();
  await a.release();
});

test("concurrent starts launch a single browser", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld({ spawnDelayMs: 30 });
  const handles = await Promise.all([1, 2, 3].map(() => attachSharedBrowser(baseOpts(profileDir, w.deps))));
  assert.equal(w.spawns.length, 1);
  assert.equal(handles.filter((h) => h.launched).length, 1);
  for (const h of handles) await h.release();
});

test("the launcher leaving does not close the browser while others use it; the last one closes it", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const launcher = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  const other = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  const ws = JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")).ws;

  await launcher.release();
  assert.ok(w.alive.has(ws), "browser survives its launcher");
  assert.equal(w.closedViaCdp.length, 0);
  assert.equal(other.browser.isConnected(), true);

  await other.release();
  assert.deepEqual(w.closedViaCdp, [ws]);
  assert.equal(fs.existsSync(path.join(profileDir, CDP_FILE)), false);
});

test("clients of dead processes are pruned", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const a = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  // A crashed process left its registration behind (pid that cannot exist).
  fs.writeFileSync(path.join(profileDir, CLIENTS_DIR, "999999999-x.json"), JSON.stringify({ pid: 2 ** 31 - 2 }));
  await a.release();
  assert.equal(w.closedViaCdp.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(profileDir, CLIENTS_DIR)), []);
});

test("a registered but dead browser is relaunched", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, CDP_FILE), JSON.stringify({ port: PORT, ws: `ws://127.0.0.1:${PORT}/devtools/browser/gone`, detached: true }));
  const h = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(h.launched, true);
  assert.equal(w.spawns.length, 1);
  await h.release();
});

test("skips the stale CDP endpoint of a dead detached process", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const stale = `ws://127.0.0.1:${PORT}/devtools/browser/stale`;
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, CDP_FILE), JSON.stringify({
    port: PORT, ws: stale, detached: true, pid: 2 ** 31 - 1,
  }));
  const connect = w.deps.connect;
  const attempts: string[] = [];
  w.deps.connect = (ws, timeoutMs) => {
    attempts.push(ws);
    return connect(ws, timeoutMs);
  };
  const handle = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(handle.launched, true);
  assert.deepEqual(attempts, [`ws://127.0.0.1:${PORT}/devtools/browser/fake-1`]);
  await handle.release();
});

test("never closes a browser launched by an older dots-acp (not detached)", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const ws = `ws://127.0.0.1:${PORT}/devtools/browser/legacy`;
  w.alive.add(ws);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, CDP_FILE), JSON.stringify({ port: PORT, ws }));
  const h = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(h.launched, false);
  await h.release();
  assert.equal(w.closedViaCdp.length, 0);
  assert.ok(w.alive.has(ws));
});

test("a browser that dies at startup is reported and leaves no locks behind", async (t) => {
  const profileDir = tmpProfile(t);
  const bad = fakeWorld({ exitOnSpawn: true });
  await assert.rejects(attachSharedBrowser(baseOpts(profileDir, bad.deps)), /terminó al arrancar/);
  assert.deepEqual(fs.readdirSync(path.join(profileDir, CLIENTS_DIR)), []);
  const good = fakeWorld();
  const h = await attachSharedBrowser({ ...baseOpts(profileDir, good.deps), lockTimeoutMs: 500 });
  assert.equal(h.launched, true);
  await h.release();
});

test("without DevToolsActivePort the endpoint is read from /json/version", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld({ viaHttp: true });
  const h = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(h.launched, true);
  assert.match(JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")).ws, /browser\/fake-1$/);
  await h.release();
});

test("refuses to launch when another process already listens on the port", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld({ portTaken: true });
  await assert.rejects(attachSharedBrowser(baseOpts(profileDir, w.deps)), /ya está en uso/);
  assert.equal(w.spawns.length, 0);
});

test("a disconnect (browser gone) unregisters the client", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const h = await attachSharedBrowser(baseOpts(profileDir, w.deps));
  assert.equal(liveClients(profileDir).length, 1);
  await h.browser.close();
  assert.equal(liveClients(profileDir).length, 0);
});

test("browser flags: profile, port, hidden window class only when not visible", () => {
  const base = { profileDir: "/p", port: 9333, windowClass: "dots-acp", headless: false, visible: false, platform: "linux" as const };
  const hidden = sharedBrowserArgs(base);
  assert.ok(hidden.includes("--user-data-dir=/p"));
  assert.ok(hidden.includes("--remote-debugging-port=9333"));
  assert.ok(hidden.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(hidden.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(hidden.includes("--password-store=basic"), "same cookie store as Playwright's launch");
  assert.ok(hidden.includes("--class=dots-acp"));
  assert.ok(!hidden.some((a) => a.startsWith("--headless")));
  assert.ok(!sharedBrowserArgs({ ...base, visible: true }).some((a) => a.startsWith("--class")));
  assert.ok(!sharedBrowserArgs({ ...base, platform: "win32" }).some((a) => a.startsWith("--class")));
  assert.ok(sharedBrowserArgs({ ...base, headless: true }).includes("--headless=new"));
  assert.equal(hidden.at(-1), "about:blank");
});

test("failed connect after launch kills spawned browser and removes CDP_FILE", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  let killed = false;
  const deps: SharedBrowserDeps = {
    ...w.deps,
    spawnBrowser(exe, args) {
      const child = w.deps.spawnBrowser(exe, args);
      return { ...child, kill: () => { killed = true; child.kill(); } };
    },
    async connect() {
      throw new Error("connect boom ws://127.0.0.1:9555/devtools/browser/private-id");
    },
  };
  await assert.rejects(attachSharedBrowser(baseOpts(profileDir, deps)), {
    message: "Chromium arrancó, pero no pude conectar por CDP al puerto 9555.",
  });
  assert.equal(killed, true, "spawned child must be killed when connect fails");
  assert.equal(fs.existsSync(path.join(profileDir, CDP_FILE)), false, "CDP_FILE must be cleaned up");
});

test("release waits for Browser.close shutdown before removing CDP_FILE", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  let cdpStillUp = false;
  const deps: SharedBrowserDeps = {
    ...w.deps,
    async connect(ws, timeoutMs) {
      const browser = await w.deps.connect(ws, timeoutMs);
      const origCdp = browser.newBrowserCDPSession.bind(browser);
      (browser as any).newBrowserCDPSession = async () => {
        const s = await origCdp();
        return {
          send: async (method: string) => {
            if (method === "Browser.close") {
              cdpStillUp = true;
              setTimeout(() => { cdpStillUp = false; }, 35);
            }
            return s.send(method as any);
          },
        };
      };
      return browser;
    },
    async probeCdp(port, timeoutMs) {
      if (cdpStillUp) return `ws://127.0.0.1:${PORT}/devtools/browser/closing`;
      return w.deps.probeCdp(port, timeoutMs);
    },
  };

  const h = await attachSharedBrowser({ ...baseOpts(profileDir, deps), closeWaitMs: 500 });
  const t0 = Date.now();
  await h.release();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 25, `expected release() to wait for CDP shutdown, took ${elapsed}ms`);
  assert.equal(cdpStillUp, false);
  assert.equal(fs.existsSync(path.join(profileDir, CDP_FILE)), false);
});

test("records headless/visible metadata in CDP_FILE and sets attachedHidden when attaching to a hidden browser", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  const first = await attachSharedBrowser({ ...baseOpts(profileDir, w.deps), headless: true, visible: false });
  assert.equal(first.launched, true);
  assert.equal(first.attachedHidden, false);
  const info = JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8"));
  assert.equal(info.headless, true);
  assert.equal(info.visible, false);

  const second = await attachSharedBrowser({ ...baseOpts(profileDir, w.deps), headless: false, visible: true });
  assert.equal(second.launched, false);
  assert.equal(second.attachedHidden, true);

  await second.release();
  await first.release();
});
