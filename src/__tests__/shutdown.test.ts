import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UNCERTAIN_SEND, backoffMs, drainWithTimeout, isCdpDisconnect, messageAlreadySent, sendWithCdpRetry, withCdpRetry } from "../shutdown.js";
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

test("CDP drop after the message was sent: resumes reading in the same thread without resending", async () => {
  // Fake thread: copies of our message in the chat, and the reply text.
  let mine = 0;
  const sends: number[] = [];
  const out: string[] = [];
  const res = await sendWithCdpRetry(new AbortController().signal, (c) => out.push(c), async (delta, n, resume) => {
    const before = mine;
    if (resume.recovering && resume.mineBefore !== undefined && await messageAlreadySent(async () => ({ threadId: "/c/t1", loaded: true, mine }), { mineBefore: resume.mineBefore, threadId: resume.threadId })) {
      delta("Hola, "); delta("mundo"); // reading resumes from the DOM: text already forwarded is not repeated
      return "end_turn";
    }
    resume.mineBefore = before;
    resume.threadId = "/c/t1";
    sends.push(n);
    mine++; // message reached the thread
    delta("Hola, ");
    throw new Error("Browser has been closed");
  }, { sleep: instant, onRetry: () => {} });
  assert.equal(res, "end_turn");
  assert.deepEqual(sends, [1]);
  assert.equal(out.join(""), "Hola, mundo");
});

test("CDP drop before the message reached the thread: resends once", async () => {
  let mine = 0;
  const sends: number[] = [];
  const res = await sendWithCdpRetry(new AbortController().signal, () => {}, async (_d, n, resume) => {
    if (resume.recovering && resume.mineBefore !== undefined && await messageAlreadySent(async () => ({ threadId: "/c/t1", loaded: true, mine }), { mineBefore: resume.mineBefore, threadId: resume.threadId })) return "end_turn";
    resume.mineBefore = mine;
    resume.threadId = "/c/t1";
    sends.push(n);
    if (n === 1) throw new Error("Target closed");
    mine++;
    return "end_turn";
  }, { sleep: instant, onRetry: () => {} });
  assert.equal(res, "end_turn");
  assert.deepEqual(sends, [1, 2]);
});

test("messageAlreadySent reports an uncertain state instead of guessing", async () => {
  const before = { mineBefore: 1, threadId: "/c/t1" };
  const snap = (mine: number, o: { threadId?: string; loaded?: boolean } = {}) => async () => ({ threadId: "threadId" in o ? o.threadId : "/c/t1", loaded: o.loaded ?? true, mine });
  const uncertain = (e: Error) => e.message === UNCERTAIN_SEND;
  // Same thread, history loaded: the count decides.
  assert.equal(await messageAlreadySent(snap(2), before), true);
  assert.equal(await messageAlreadySent(snap(1), before), false);
  await assert.rejects(messageAlreadySent(snap(0), before), uncertain);
  // Different or unknown thread: never resend, even if the count matches.
  await assert.rejects(messageAlreadySent(snap(1, { threadId: "/c/otro" }), before), uncertain);
  await assert.rejects(messageAlreadySent(snap(1, { threadId: undefined }), before), uncertain);
  await assert.rejects(messageAlreadySent(snap(1), { mineBefore: 1 }), uncertain);
  // History still loading: an equal (or higher) count is not proof.
  await assert.rejects(messageAlreadySent(snap(1, { loaded: false }), before), uncertain);
  await assert.rejects(messageAlreadySent(snap(2, { loaded: false }), before), uncertain);
  await assert.rejects(messageAlreadySent(async () => { throw new Error("selector roto"); }, before), uncertain);
  await assert.rejects(messageAlreadySent(async () => { throw new Error("Target closed"); }, before), /Target closed/);
  // An uncertain state is never retried (no automatic resend).
  let calls = 0;
  await assert.rejects(sendWithCdpRetry(new AbortController().signal, () => {}, async () => { calls++; throw new Error(UNCERTAIN_SEND); }, { sleep: instant }));
  assert.equal(calls, 1);
});

for (const [name, after] of [
  ["a different thread", { threadId: "/c/otro", loaded: true }],
  ["history still loading", { threadId: "/c/t1", loaded: false }],
] as const) {
  test(`CDP drop, reconnected to ${name}: UNCERTAIN_SEND without resending`, async () => {
    const sends: number[] = [];
    await assert.rejects(sendWithCdpRetry(new AbortController().signal, () => {}, async (_d, n, resume) => {
      if (resume.recovering && resume.mineBefore !== undefined && await messageAlreadySent(async () => ({ ...after, mine: 0 }), { mineBefore: resume.mineBefore, threadId: resume.threadId })) return "end_turn";
      resume.mineBefore = 0;
      resume.threadId = "/c/t1";
      sends.push(n);
      throw new Error("Target closed");
    }, { sleep: instant, onRetry: () => {} }), (e: Error) => e.message === UNCERTAIN_SEND);
    assert.deepEqual(sends, [1]);
  });
}
