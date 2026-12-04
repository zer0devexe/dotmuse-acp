import assert from "node:assert/strict";
import test from "node:test";
import { ToolSessions } from "../mcp/tool-sessions.js";

const sessionId = "acp-session";
const cwd = process.cwd();
const signal = new AbortController().signal;

test("project calls require the current turn token and never relay it to T3", async (t) => {
  const tools = new ToolSessions(1000);
  t.after(() => tools.close());
  const first = tools.register(sessionId, cwd)!;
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
  const second = tools.register(sessionId, cwd)!;
  assert.notEqual(second.toolToken, first.toolToken);
  assert.equal((await tools.call("list_dir", { toolToken: first.toolToken })).isError, true);
  assert.equal((await tools.call("list_dir", { toolToken: second.toolToken })).isError, undefined);
});
