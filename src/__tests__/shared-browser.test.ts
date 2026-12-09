import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  attachSharedBrowser,
  sharedBrowserArgs,
  liveClients,
  profileHolderPid,
  CDP_FILE,
  CLIENTS_DIR,
  LAUNCH_LOCK_FILE,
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

test("profileHolderPid validates SingletonLock target, hostname, liveness and Chromium process name", {
  skip: process.platform === "win32",
}, (t) => {
  const profileDir = tmpProfile(t);
  fs.mkdirSync(profileDir, { recursive: true });
  const lock = path.join(profileDir, "SingletonLock");

  assert.equal(profileHolderPid(profileDir), null, "missing SingletonLock");

  fs.symlinkSync("malformed-target", lock);
  assert.equal(profileHolderPid(profileDir), null, "malformed target");

  fs.unlinkSync(lock);
  fs.symlinkSync(`other-host-${process.pid}`, lock);
  assert.equal(profileHolderPid(profileDir), null, "different hostname");

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
  fs.unlinkSync(lock);
  fs.symlinkSync(`${os.hostname()}-${deadPid}`, lock);
  assert.equal(profileHolderPid(profileDir), null, "dead PID");

  if (process.platform === "linux") {
    fs.unlinkSync(lock);
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, lock);
    assert.equal(profileHolderPid(profileDir), null, "reused PID belonging to node, not Chromium");
  }
});

test("launch timeout kills the spawned browser and lock timeout fails cleanly", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  let killed = false;
  const timeoutDeps: SharedBrowserDeps = {
    ...w.deps,
    spawnBrowser() {
      return { pid: process.pid, exited: new Promise(() => {}), hasExited: () => false, kill: () => { killed = true; } };
    },
  };
  await assert.rejects(
    attachSharedBrowser({ ...baseOpts(profileDir, timeoutDeps), launchTimeoutMs: 30, pollMs: 5 }),
    /no abrió el puerto de depuración/,
  );
  assert.equal(killed, true);
  assert.deepEqual(fs.readdirSync(path.join(profileDir, CLIENTS_DIR)), []);

  // Lock held by current live PID causes lock timeout.
  fs.writeFileSync(
    path.join(profileDir, LAUNCH_LOCK_FILE),
    JSON.stringify({ pid: process.pid, token: "held", ts: Date.now() }),
    { mode: 0o600 },
  );
  await assert.rejects(
    attachSharedBrowser({ ...baseOpts(profileDir, w.deps), lockTimeoutMs: 40, pollMs: 10 }),
    /Otro proceso lleva demasiado tiempo/,
  );
});

test("empty browser.contexts() creates a newContext, release() is idempotent and tolerates CDP close errors", async (t) => {
  const profileDir = tmpProfile(t);
  const w = fakeWorld();
  let newContextCalls = 0;
  let disconnectCalls = 0;
  const deps: SharedBrowserDeps = {
    ...w.deps,
    async connect(ws, timeoutMs) {
      const browser = await w.deps.connect(ws, timeoutMs);
      const origClose = browser.close.bind(browser);
      (browser as any).contexts = () => [];
      (browser as any).newContext = async () => { newContextCalls++; return { pages: () => [] }; };
      (browser as any).newBrowserCDPSession = async () => ({
        send: async () => { throw new Error("cdp failed"); },
      });
      (browser as any).close = async () => { disconnectCalls++; return origClose(); };
      return browser;
    },
  };
  const h = await attachSharedBrowser({ ...baseOpts(profileDir, deps), closeWaitMs: 30 });
  assert.equal(newContextCalls, 1);
  // Second release call must be a no-op; CDP close failure must still remove CDP_FILE and disconnect.
  await h.release();
  await h.release();
  assert.equal(disconnectCalls, 1);
  assert.equal(fs.existsSync(path.join(profileDir, CDP_FILE)), false);
});

test("liveClients handles missing dir, exceptFile and corrupt client entries", (t) => {
  const profileDir = tmpProfile(t);
  assert.deepEqual(liveClients(profileDir), []);

  const clientsDir = path.join(profileDir, CLIENTS_DIR);
  fs.mkdirSync(clientsDir, { recursive: true });
  const keep = path.join(clientsDir, "self.json");
  const other = path.join(clientsDir, "other.json");
  const corrupt = path.join(clientsDir, "corrupt.json");
  fs.writeFileSync(keep, JSON.stringify({ pid: process.pid }));
  fs.writeFileSync(other, JSON.stringify({ pid: process.pid }));
  fs.writeFileSync(corrupt, "{not json");

  assert.deepEqual(liveClients(profileDir, keep), [other]);
  assert.equal(fs.existsSync(corrupt), false, "corrupt client file should be pruned");
});

test("default probeCdp detects occupied ports over HTTP and ignores mismatched DevToolsActivePort", async (t) => {
  const profileDir = tmpProfile(t);
  let body = JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:0/devtools/browser/external" });
  const srv = http.createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(body));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const port = (srv.address() as { port: number }).port;

  // Omit probeCdp from deps so defaultDeps.probeCdp is exercised against our real HTTP server.
  const w = fakeWorld();
  const { probeCdp: _omit, ...noProbeDeps } = w.deps;
  await assert.rejects(
    attachSharedBrowser({ ...baseOpts(profileDir, w.deps), port, deps: noProbeDeps }),
    /ya está en uso/,
  );

  // When /json/version returns non-string webSocketDebuggerUrl, probeCdp returns null (not occupied).
  body = JSON.stringify({ webSocketDebuggerUrl: 123 });
  // Spawn writes mismatched DevToolsActivePort first, then switches HTTP response to valid ws URL.
  const deps: Partial<SharedBrowserDeps> = {
    ...noProbeDeps,
    spawnBrowser(_exe, args) {
      const dir = args.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
      fs.writeFileSync(path.join(dir, "DevToolsActivePort"), `${port + 1}\n/devtools/browser/wrong-port`);
      const ws = `ws://127.0.0.1:${port}/devtools/browser/via-http`;
      setTimeout(() => {
        body = JSON.stringify({ webSocketDebuggerUrl: ws });
        w.alive.add(ws);
      }, 15);
      return { pid: process.pid, exited: new Promise(() => {}), hasExited: () => false, kill: () => {} };
    },
  };
  const h = await attachSharedBrowser({ ...baseOpts(profileDir, w.deps), port, deps, closeWaitMs: 20 });
  assert.equal(h.launched, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")).ws, `ws://127.0.0.1:${port}/devtools/browser/via-http`);
  body = "{invalid-json";
  await h.release();
});

test("sharedBrowserArgs honors DOTS_USER_AGENT override in headless mode", (t) => {
  const prev = process.env.DOTS_USER_AGENT;
  t.after(() => {
    if (prev === undefined) delete process.env.DOTS_USER_AGENT;
    else process.env.DOTS_USER_AGENT = prev;
  });
  process.env.DOTS_USER_AGENT = "  CustomAgent/1.0  ";
  const args = sharedBrowserArgs({
    profileDir: "/p",
    port: 9333,
    windowClass: "dots-acp",
    headless: true,
    visible: false,
    platform: "darwin",
  });
  assert.ok(args.includes("--user-agent=CustomAgent/1.0"));
  assert.ok(!args.some((a) => a.startsWith("--class=")));
});
