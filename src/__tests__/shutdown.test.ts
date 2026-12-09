import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backoffMs, drainWithTimeout, isCdpDisconnect, withCdpRetry } from "../shutdown.js";
import { drainTurns } from "../agent.js";
import { Daemon } from "../mcp/daemon.js";

const instant = () => Promise.resolve();
const never = () => new Promise<void>(() => {});

test("drainWithTimeout reports whether pending work settled", async () => {
  assert.equal(await drainWithTimeout([Promise.resolve(1), Promise.reject(new Error("x"))], 1000, { sleep: never }), true);
  assert.equal(await drainWithTimeout([new Promise(() => {})], 1000, { sleep: instant }), false);
});

test("isCdpDisconnect recognises Playwright connection errors only", () => {
  assert.equal(isCdpDisconnect(new Error("Target page, context or browser has been closed")), true);
  assert.equal(isCdpDisconnect(new Error("browserType.connectOverCDP: WebSocket closed")), true);
  assert.equal(isCdpDisconnect(new Error("No hay sesión en chatgpt")), false);
});

test("backoffMs grows exponentially and stays under the cap", () => {
  assert.equal(backoffMs(1, 500, 8000, () => 1), 500);
  assert.equal(backoffMs(3, 500, 8000, () => 1), 2000);
  assert.equal(backoffMs(10, 500, 8000, () => 1), 8000);
  assert.equal(backoffMs(3, 500, 8000, () => 0), 1000);
});

test("withCdpRetry retries CDP drops with backoff, then succeeds", async () => {
  const waits: number[] = [];
  let calls = 0;
  const out = await withCdpRetry(async () => {
    if (++calls < 3) throw new Error("Browser has been closed");
    return "ok";
  }, { retries: 3, baseMs: 100, maxMs: 1000, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(out, "ok");
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[1] >= 100 && waits[1] <= 200);
});

test("withCdpRetry gives up after the retry budget, on other errors, or when canRetry says no", async () => {
  let calls = 0;
  await assert.rejects(withCdpRetry(async () => { calls++; throw new Error("Target closed"); }, { retries: 2, sleep: instant }), /Target closed/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(withCdpRetry(async () => { calls++; throw new Error("selector roto"); }, { sleep: instant }), /selector roto/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withCdpRetry(async () => { calls++; throw new Error("Target closed"); }, { sleep: instant, canRetry: () => false }), /Target closed/);
  assert.equal(calls, 1);
});

test("withCdpRetry stops when the turn is aborted", async () => {
  const ac = new AbortController();
  let calls = 0;
  await assert.rejects(withCdpRetry(async () => { calls++; ac.abort(); throw new Error("Target closed"); }, { signal: ac.signal, sleep: instant }));
  assert.equal(calls, 1);
});

test("drainTurns lets finished turns complete without cancelling them", async () => {
  const events: string[] = [];
  const ok = await drainTurns(() => [Promise.resolve()], () => events.push("cancel"), () => events.push("close"), 1000, { sleep: never });
  assert.equal(ok, true);
  assert.deepEqual(events, ["close"]);
});

test("drainTurns cancels stuck turns after the timeout, then closes", async () => {
  const events: string[] = [];
  let finish!: () => void;
  const turn = new Promise<void>((r) => { finish = r; });
  let sleeps = 0;
  const ok = await drainTurns(() => [turn], () => { events.push("cancel"); finish(); }, () => events.push("close"), 1000, {
    sleep: () => (++sleeps === 1 ? Promise.resolve() : never()),
  });
  assert.equal(ok, false);
  assert.deepEqual(events, ["cancel", "close"]);
});

test("daemon close persists subscriptions atomically and is idempotent", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-shutdown-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = new Daemon({ token: "t", ipcToken: "i", stateDir: dir, mcpPort: 0, ipcPort: 0 });
  await d.start();
  d.subs.set("s1", { id: "s1", name: "t3.prompt", arguments: {}, url: "https://example.com/cb", secret: "x", expiresAt: null });
  d.subs.set("old", { id: "old", name: "t3.prompt", arguments: {}, url: "https://example.com/cb", secret: "x", expiresAt: 1 });
  await Promise.all([d.close(1000, { sleep: never }), d.close()]);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "subscriptions.json"), "utf8"));
  assert.deepEqual(saved.map((s: { id: string }) => s.id), ["s1"]);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  assert.equal(d.pendingTurns(), 0);
});
