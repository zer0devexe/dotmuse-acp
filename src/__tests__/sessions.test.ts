import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  KeyedLock,
  acquireFileLock,
  isPidAlive,
  ConversationStore,
  SharedSessionTracker,
  isConversationUrl,
} from "../sessions.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("KeyedLock serializes same key FIFO and runs different keys concurrently", async () => {
  const lock = new KeyedLock();
  const events: string[] = [];

  const a1 = lock.withLock("dot", undefined, async () => {
    events.push("a1:start");
    await sleep(30);
    events.push("a1:end");
    return "a1";
  });
  const a2 = lock.withLock("dot", undefined, async () => {
    events.push("a2:start");
    await sleep(10);
    events.push("a2:end");
    return "a2";
  });
  const b1 = lock.withLock("muse", undefined, async () => {
    events.push("b1:start");
    await sleep(10);
    events.push("b1:end");
    return "b1";
  });

  const results = await Promise.all([a1, a2, b1]);
  assert.deepEqual(results, ["a1", "a2", "b1"]);
  // a2 must never start before a1 ends
  assert.ok(events.indexOf("a1:end") < events.indexOf("a2:start"), `unexpected order: ${events.join(",")}`);
  // b1 (different key) starts while a1 is still running
  assert.ok(events.indexOf("b1:start") < events.indexOf("a1:end"), `expected concurrency across keys: ${events.join(",")}`);
});

test("KeyedLock aborts a queued waiter immediately without blocking subsequent waiters", async () => {
  const lock = new KeyedLock();
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));

  const p1 = lock.withLock("k", undefined, async () => {
    events.push("p1:start");
    await firstGate;
    events.push("p1:end");
  });

  const ac2 = new AbortController();
  const p2 = lock.withLock("k", ac2.signal, async () => {
    events.push("p2:should-not-run");
  });

  const p3 = lock.withLock("k", undefined, async () => {
    events.push("p3:ran");
    return "ok";
  });

  await sleep(10);
  ac2.abort();
  assert.equal(await p2, null);

  releaseFirst();
  await p1;
  assert.equal(await p3, "ok");
  assert.deepEqual(events, ["p1:start", "p1:end", "p3:ran"]);
});

test("KeyedLock releases on error", async () => {
  const lock = new KeyedLock();
  await assert.rejects(
    () => lock.withLock("k", undefined, async () => { throw new Error("boom"); }),
    /boom/,
  );
  const next = await lock.withLock("k", undefined, async () => 42);
  assert.equal(next, 42);
});

test("acquireFileLock serializes, respects AbortSignal, and recovers dead-PID stale locks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "dotmuse-turn.lock");

  const rel1 = await acquireFileLock(lockPath, undefined, { pollMs: 10 });
  assert.ok(rel1);
  if (process.platform !== "win32") assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);

  // Aborting a second waiter returns null promptly without stealing the lock.
  const ac = new AbortController();
  const waiting = acquireFileLock(lockPath, ac.signal, { pollMs: 10 });
  setTimeout(() => ac.abort(), 25);
  assert.equal(await waiting, null);
  assert.ok(fs.existsSync(lockPath));

  // A third waiter acquires once rel1 releases.
  let acquired2 = false;
  const p2 = acquireFileLock(lockPath, undefined, { pollMs: 10 }).then((r) => {
    acquired2 = true;
    return r;
  });
  await sleep(25);
  assert.equal(acquired2, false);
  rel1();
  const rel2 = await p2;
  assert.ok(rel2);
  rel2();
  assert.equal(fs.existsSync(lockPath), false);

  // Dead PID stale lock recovery: spawn a child that exits immediately to get a guaranteed-dead PID.
  const child = spawnSync(process.execPath, ["-e", ""]);
  const deadPid = child.pid!;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: "stale-tok", ts: Date.now() }), { mode: 0o600 });
  const rel3 = await acquireFileLock(lockPath, undefined, { pollMs: 10 });
  assert.ok(rel3, "should recover stale lock from dead PID");
  rel3();
  assert.equal(fs.existsSync(lockPath), false);
});

test("isConversationUrl identifies distinct same-origin conversation URLs", () => {
  assert.equal(isConversationUrl("https://muse.ai/c/abc123", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("https://muse.ai/chat/thread-9", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("https://muse.ai/?chat=42", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("https://muse.ai/#/chat/99", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("https://chatgpt.com/c/674f-abc", "https://chatgpt.com/"), true);

  assert.equal(isConversationUrl("https://muse.ai/", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/#", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/home", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/login", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/auth/callback", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://chatgpt.com/dots/home", "https://chatgpt.com/"), false);
  assert.equal(isConversationUrl("https://muse.ai/thread/new", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/chat/new", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://muse.ai/thread/abc123", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("about:blank", "https://muse.ai/"), false);
  assert.equal(isConversationUrl("https://evil.example/c/123", "https://muse.ai/"), false);
});

test("ConversationStore persists per-(backend, sessionId) URLs privately and safely", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-conv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const s1 = new ConversationStore(dir);
  const s2 = new ConversationStore(dir); // simulates a second process

  assert.equal(s1.get("meta", "sess-a"), undefined);
  s1.set("meta", "sess-a", "https://muse.ai/c/a1");
  s2.set("meta", "sess-b", "https://muse.ai/c/b2");
  s2.set("chatgpt", "sess-a", "https://chatgpt.com/c/c3");

  assert.equal(s1.get("meta", "sess-a"), "https://muse.ai/c/a1");
  assert.equal(s1.get("meta", "sess-b"), "https://muse.ai/c/b2");
  assert.equal(s1.get("chatgpt", "sess-a"), "https://chatgpt.com/c/c3");
  if (process.platform !== "win32") assert.equal(fs.statSync(s1.filePath).mode & 0o777, 0o600);

  s1.delete("meta", "sess-a");
  assert.equal(s2.get("meta", "sess-a"), undefined);
  assert.equal(s2.get("meta", "sess-b"), "https://muse.ai/c/b2");

  // Corrupt file is handled gracefully.
  fs.writeFileSync(s1.filePath, "{not valid json");
  assert.equal(s1.get("meta", "sess-b"), undefined);
  s1.set("meta", "sess-c", "https://muse.ai/c/c4");
  assert.equal(s2.get("meta", "sess-c"), "https://muse.ai/c/c4");
});

test("SharedSessionTracker detects session and cwd switches across instances", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-shared-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const t1 = new SharedSessionTracker(dir);
  const t2 = new SharedSessionTracker(dir);

  assert.equal(t1.didSwitch("sess-a", "/proj/a"), false);
  t1.record("sess-a", "/proj/a");
  assert.equal(t2.didSwitch("sess-a", "/proj/a"), false);
  assert.equal(t2.didSwitch("sess-b", "/proj/b"), true);
  assert.equal(t2.didSwitch("sess-a", "/proj/other"), true);
  t2.record("sess-b", "/proj/b");
  assert.equal(t1.didSwitch("sess-a", "/proj/a"), true);
});

test("aborting the last queued waiter keeps the active owner locked", async () => {
  const lock = new KeyedLock();
  const release = await lock.acquire("shared");
  assert.ok(release);
  const controller = new AbortController();
  const aborted = lock.acquire("shared", controller.signal);
  controller.abort();
  assert.equal(await aborted, null);

  let acquired = false;
  const successor = lock.acquire("shared").then((unlock) => {
    acquired = true;
    unlock?.();
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    assert.equal(acquired, false);
  } finally {
    release();
  }
  await successor;
  assert.equal(acquired, true);
});

test("KeyedLock handles pre-aborted signals and idempotent double release", async () => {
  const lock = new KeyedLock();
  const ac = new AbortController();
  ac.abort();
  assert.equal(await lock.acquire("k", ac.signal), null);
  assert.equal(await lock.withLock("k", ac.signal, async () => "nope"), null);

  const rel = await lock.acquire("k");
  assert.ok(rel);
  rel();
  rel(); // second call must be a safe no-op
  assert.equal(await lock.withLock("k", undefined, async () => "ok"), "ok");
});

test("isPidAlive rejects invalid and dead PIDs and accepts current PID", () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
    assert.equal(isPidAlive(bad), false, String(bad));
  }
  assert.equal(isPidAlive(process.pid), true);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  assert.equal(isPidAlive(dead), false);
});

test("acquireFileLock handles pre-aborted signal, corrupt lockfile aging, double release and non-EEXIST errors", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-lock-edge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "test.lock");

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await acquireFileLock(lockPath, preAborted.signal), null);
  assert.equal(fs.existsSync(lockPath), false);

  // Fresh corrupt lockfile is respected until corruptAgeMs elapses, then recovered.
  fs.writeFileSync(lockPath, "{corrupt");
  const shortAbort = new AbortController();
  setTimeout(() => shortAbort.abort(), 30);
  assert.equal(await acquireFileLock(lockPath, shortAbort.signal, { pollMs: 10, corruptAgeMs: 5_000 }), null);
  assert.equal(fs.existsSync(lockPath), true, "fresh corrupt lockfile must not be stolen immediately");

  // Once corruptAgeMs passes, it is reclaimed.
  const rel = await acquireFileLock(lockPath, undefined, { pollMs: 10, corruptAgeMs: 10 });
  assert.ok(rel);
  rel();
  // Re-acquire by a new owner, then call old rel() again -> must NOT unlink new owner's lock.
  const rel2 = await acquireFileLock(lockPath, undefined, { pollMs: 10 });
  assert.ok(rel2);
  rel();
  assert.equal(fs.existsSync(lockPath), true, "stale release callback must not remove another owner's lock");
  rel2();
  assert.equal(fs.existsSync(lockPath), false);

  // A directory at lockPath must fail fast instead of spinning forever on EEXIST/EISDIR.
  const dirLock = path.join(dir, "as-dir");
  fs.mkdirSync(dirLock);
  await assert.rejects(acquireFileLock(dirLock, undefined, { pollMs: 5 }), /es un directorio/);
});

test("isConversationUrl rejects malformed, non-http, hash-root and auth routes while allowing query/hash routes", () => {
  for (const bad of [
    "not a url",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://muse.ai/#/",
    "https://muse.ai/signin",
    "https://muse.ai/sign-in",
    "https://muse.ai/oauth/callback",
    "https://muse.ai/signup",
    "https://muse.ai/join",
    "https://muse.ai/new",
    "https://muse.ai/threads/new",
    "https://muse.ai/chats/new",
  ]) {
    assert.equal(isConversationUrl(bad, "https://muse.ai/"), false, bad);
  }
  assert.equal(isConversationUrl("https://muse.ai/home#chat-1", "https://muse.ai/"), true);
  assert.equal(isConversationUrl("https://muse.ai/new?id=1", "https://muse.ai/"), true);
});

test("ConversationStore evicts oldest entries past 500, ignores array JSON and no-ops missing deletes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-conv-evict-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConversationStore(dir);

  // Deleting an absent key does not even create the file.
  store.delete("meta", "missing");
  assert.equal(fs.existsSync(store.filePath), false);

  // Array JSON or empty url entries are handled safely.
  fs.writeFileSync(store.filePath, "[]");
  assert.equal(store.get("meta", "any"), undefined);
  fs.writeFileSync(store.filePath, JSON.stringify({ "meta:empty": { url: "", updatedAt: 1 } }));
  assert.equal(store.get("meta", "empty"), undefined);

  // Pre-seed 502 records with ascending updatedAt, then set 1 more -> trims to 500 newest.
  const seeded: Record<string, { url: string; updatedAt: number }> = {};
  for (let i = 1; i <= 502; i++) {
    seeded[`meta:s${i}`] = { url: `https://muse.ai/c/${i}`, updatedAt: i };
  }
  fs.writeFileSync(store.filePath, JSON.stringify(seeded));
  store.set("meta", "s503", "https://muse.ai/c/503");

  const stored = JSON.parse(fs.readFileSync(store.filePath, "utf8")) as Record<string, unknown>;
  assert.equal(Object.keys(stored).length, 500);
  assert.equal(store.get("meta", "s1"), undefined);
  assert.equal(store.get("meta", "s3"), undefined);
  assert.equal(store.get("meta", "s4"), "https://muse.ai/c/4");
  assert.equal(store.get("meta", "s503"), "https://muse.ai/c/503");
});

test("SharedSessionTracker ignores corrupt or incomplete JSON", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tracker-bad-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tracker = new SharedSessionTracker(dir);

  fs.writeFileSync(tracker.filePath, "{bad");
  assert.equal(tracker.read(), null);
  assert.equal(tracker.didSwitch("s", "/p"), false);

  fs.writeFileSync(tracker.filePath, JSON.stringify({ sessionId: "s" }));
  assert.equal(tracker.read(), null);
  assert.equal(tracker.didSwitch("s", "/p"), false);
});
