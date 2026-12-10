import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolSessions } from "../mcp/tool-sessions.js";

const sessionId = "acp-session";
const cwd = process.cwd();
const signal = new AbortController().signal;

test("project calls require the current turn token and never relay it to T3", async (t) => {
  const tools = new ToolSessions(1000);
  t.after(() => tools.close());
  const first = tools.register(sessionId, cwd);
  assert.ok("toolToken" in first);
  assert.notEqual(first.toolToken, sessionId);
  assert.notEqual(first.toolToken, first.registrationId);
  assert.ok(Buffer.from(first.toolToken, "base64url").length >= 16);

  assert.equal((await tools.call("list_dir", { sessionId })).isError, true);
  assert.equal((await tools.call("write_file", { toolToken: "A".repeat(32), path: "x", content: "x" })).isError, true);
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, undefined);
  const registration = { sessionId, registrationId: first.registrationId };
  const batch = await tools.poll(registration, 0, signal);
  assert.deepEqual(batch?.events.map((event) => event.type), ["started", "running", "finished"]);
  assert.ok(!JSON.stringify(batch).includes(first.toolToken));

  assert.ok(tools.unregister(registration, batch!.cursor));
  const second = tools.register(sessionId, cwd);
  assert.ok("toolToken" in second);
  assert.notEqual(second.toolToken, first.toolToken);
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, true);
  assert.equal((await tools.call("list_dir", { toolToken: second.toolToken })).isError, undefined);
});

test("a disconnected ACP poll allows replacing its registration immediately", async (t) => {
  const tools = new ToolSessions(1000);
  t.after(() => tools.close());
  const first = tools.register(sessionId, cwd);
  assert.ok("toolToken" in first);
  const registration = { sessionId, registrationId: first.registrationId };
  const poll = new AbortController();
  const waiting = tools.poll(registration, 0, poll.signal);
  const conflict = tools.register(sessionId, cwd);
  assert.ok("error" in conflict);
  assert.match(conflict.error, /Sesión en uso/);

  poll.abort();
  await waiting;
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, true);
  const second = tools.register(sessionId, cwd);
  assert.ok("toolToken" in second);
  assert.equal(tools.unregister(registration, 0), undefined);
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, true);
  assert.equal((await tools.call("list_dir", { toolToken: second.toolToken })).isError, undefined);
});

test("registration can be recovered after polls stop even if status was checked", async (t) => {
  const clock = t.mock.method(Date, "now");
  const tools = new ToolSessions(1000);
  t.after(() => tools.close());
  clock.mock.mockImplementation(() => 10_000);
  const first = tools.register(sessionId, cwd);
  assert.ok("toolToken" in first);
  const registration = { sessionId, registrationId: first.registrationId };
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, undefined);
  clock.mock.mockImplementation(() => 14_000);
  assert.ok(await tools.poll(registration, 0, signal));
  clock.mock.mockImplementation(() => 15_001);
  assert.ok("error" in tools.register(sessionId, cwd));
  clock.mock.mockImplementation(() => 19_001);
  assert.ok(tools.activity(registration));
  assert.ok("registrationId" in tools.register(sessionId, cwd));
});

test("register validates sessionId, absolute directory cwd and closing state", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ts-reg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "not-a-dir.txt");
  fs.writeFileSync(filePath, "x");
  const tools = new ToolSessions(1000);

  for (const badId of ["", "   ", "a".repeat(257), 123]) {
    assert.ok("error" in tools.register(badId, dir), `bad sessionId: ${String(badId)}`);
  }
  assert.ok("error" in tools.register("s1", "relative/path"));
  assert.ok("error" in tools.register("s1", path.join(dir, "does-not-exist")));
  const asFile = tools.register("s1", filePath);
  assert.ok("error" in asFile);
  assert.match(asFile.error, /no es un directorio/);

  await tools.close();
  const closed = tools.register("s1", dir);
  assert.ok("error" in closed);
  assert.match(closed.error, /se está cerrando/);
});

test("call validates schema types, delegate modes, queue overflow and request abort", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ts-call-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new ToolSessions(500);
  t.after(() => tools.close());

  const reg = tools.register("s-valid", dir, false);
  assert.ok("toolToken" in reg);
  const { toolToken, registrationId } = reg;
  const registration = { sessionId: "s-valid", registrationId };

  // Unknown tool, non-object args, array args
  assert.match((await tools.call("unknown_tool", { toolToken })).content[0].text, /desconocida/);
  assert.match((await tools.call("list_dir", null)).content[0].text, /como objeto/);
  assert.match((await tools.call("list_dir", [])).content[0].text, /como objeto/);

  // Field type mismatches: integer < 1, non-integer, string, boolean, array with non-strings, missing required
  assert.equal((await tools.call("read_file", { toolToken })).isError, true);
  assert.equal((await tools.call("read_file", { toolToken, path: "a", offset: 0 })).isError, true);
  assert.equal((await tools.call("read_file", { toolToken, path: "a", offset: 1.5 })).isError, true);
  assert.equal((await tools.call("read_file", { toolToken, path: 42 })).isError, true);
  assert.equal((await tools.call("gh", { toolToken, args: ["pr", 123] })).isError, true);
  assert.equal((await tools.call("delegate", { toolToken, assistant: "jarvis", task: "x", wait: "yes" })).isError, true);

  // delegate disabled when session registered with delegate=false
  const noDel = await tools.call("delegate", { toolToken, assistant: "jarvis", task: "x" });
  assert.equal(noDel.isError, true);
  assert.match(noDel.content[0].text, /no está disponible/);

  // Already-aborted requestSignal cancels immediately
  const preAborted = new AbortController();
  preAborted.abort();
  const abortedCall = await tools.call("list_dir", { toolToken }, preAborted.signal);
  assert.equal(abortedCall.isError, true);
  assert.match(abortedCall.content[0].text, /cancelada/);

  // Concurrent poll and invalid cursors return undefined
  const ac1 = new AbortController();
  const pendingPoll = tools.poll(registration, 0, ac1.signal);
  assert.equal(await tools.poll(registration, 0, signal), undefined, "concurrent poll rejected");
  ac1.abort();
  await pendingPoll;
  // Re-register cleanly since aborted poll expired pollFreshUntil
  const reg2 = tools.register("s-valid", dir, true);
  assert.ok("toolToken" in reg2);
  const r2 = { sessionId: "s-valid", registrationId: reg2.registrationId };
  assert.equal(await tools.poll(r2, -1, signal), undefined);
  assert.equal(await tools.poll(r2, 1.5, signal), undefined);
  assert.equal(await tools.poll(r2, 5, signal), undefined);
  assert.equal(await tools.poll(r2, 0, preAborted.signal), undefined);

  // Queue overflow past MAX_QUEUED_EVENTS (48): each list_dir emits 3 events (started, running, finished).
  for (let i = 0; i < 15; i++) {
    assert.equal((await tools.call("list_dir", { toolToken: reg2.toolToken })).isError, undefined);
  }
  const overflow = await tools.call("list_dir", { toolToken: reg2.toolToken });
  assert.equal(overflow.isError, true);
  assert.match(overflow.content[0].text, /demasiadas llamadas MCP pendientes/);
});

test("aborting requestSignal cancels permission wait and delegate execute, and late decide() after deadline returns false", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ts-cancel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new ToolSessions(5_000);
  t.after(() => tools.close());
  const reg = tools.register("s-cancel", dir, true);
  assert.ok("toolToken" in reg);
  const registration = { sessionId: "s-cancel", registrationId: reg.registrationId };

  // 1) Abort during permission wait
  const req1 = new AbortController();
  const writeCall = tools.call("write_file", { toolToken: reg.toolToken, path: "x.txt", content: "hi" }, req1.signal);
  const batch1 = await tools.poll(registration, 0, signal);
  const tc1 = batch1!.events[0].toolCallId;
  req1.abort();
  const res1 = await writeCall;
  assert.equal(res1.isError, true);
  assert.match(res1.content[0].text, /cancelada/);
  assert.equal(tools.decide(registration, tc1, true), false);

  // 2) Abort while runInAgent (delegate execute) is waiting for /tools/result
  const req2 = new AbortController();
  const delCall = tools.call("delegate", { toolToken: reg.toolToken, assistant: "jarvis", task: "work" }, req2.signal);
  const batch2 = await tools.poll(registration, batch1!.cursor, signal);
  const startedDel = batch2!.events.find((e) => e.type === "started")!;
  assert.equal(tools.decide(registration, startedDel.toolCallId, true), true);
  const batch3 = await tools.poll(registration, batch2!.cursor, signal);
  assert.ok(batch3!.events.some((e) => e.type === "execute" && e.toolCallId === startedDel.toolCallId));
  req2.abort();
  const res2 = await delCall;
  assert.equal(res2.isError, true);
  assert.match(res2.content[0].text, /cancelada/);
  assert.equal(tools.complete(registration, startedDel.toolCallId, "late", false), false);

  // 3) decide() after deadline has passed (before timer fires) returns false and expires permission
  let now = 100_000;
  const clock = t.mock.method(Date, "now", () => now);
  const reg3 = tools.register("s-exp", dir, false);
  assert.ok("toolToken" in reg3);
  const r3 = { sessionId: "s-exp", registrationId: reg3.registrationId };
  const expCall = tools.call("write_file", { toolToken: reg3.toolToken, path: "y.txt", content: "no" });
  const expBatch = await tools.poll(r3, 0, signal);
  const expId = expBatch!.events[0].toolCallId;
  now = 200_000; // jump past deadline
  assert.equal(tools.decide(r3, expId, true), false);
  const expRes = await expCall;
  assert.equal(expRes.isError, true);
  assert.match(expRes.content[0].text, /tiempo de espera agotado/);
  clock.mock.restore();
});
