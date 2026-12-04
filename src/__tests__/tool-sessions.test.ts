import assert from "node:assert/strict";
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
