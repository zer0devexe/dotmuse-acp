import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Daemon } from "../dist/mcp/daemon.js";
import { spawnAcpAgent } from "./helpers/acp-stdio-client.mjs";

async function fixture(t, permissionTimeoutMs) {
  const stateDir = fs.mkdtempSync(join(tmpdir(), "dots-mcp-tools-"));
  const cwd = fs.mkdtempSync(join(tmpdir(), "dots-mcp-cwd-"));
  const daemon = new Daemon({ token: "public-token", ipcToken: "local-token", stateDir, mcpPort: 0, ipcPort: 0, permissionTimeoutMs });
  const { mcpPort, ipcPort } = await daemon.start();
  t.after(async () => {
    await daemon.close();
    fs.rmSync(cwd, { force: true, recursive: true });
    fs.rmSync(stateDir, { force: true, recursive: true });
  });
  const rpc = async (method, params = {}, token = "public-token") => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp/${token}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? (await res.json()).result : res.status;
  };
  const ipc = async (route, body, token = daemon.ipcToken) => {
    const res = await fetch(`http://127.0.0.1:${ipcPort}/tools/${route}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return res.ok ? res.json() : res.status;
  };
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  return { daemon, cwd, stateDir, ipc, ipcPort, rpc, call };
}

test("MCP project tools validate credentials, schemas and session working directories", async (t) => {
  const { daemon, cwd, ipc, rpc, call } = await fixture(t);
  fs.writeFileSync(join(cwd, "source.txt"), "uno\ndos");
  const sessionId = "tool-test";
  const path = "source.txt";
  assert.equal(await rpc("tools/list", {}, daemon.ipcToken), 401);
  const { tools } = await rpc("tools/list");
  assert.deepEqual(tools.map((tool) => tool.name), ["t3_reply", "list_dir", "read_file", "search", "write_file", "edit_file", "run", "gh", "delegate", "delegate_status"]);
  assert.ok(tools[0].inputSchema.required.includes("sessionId"));
  assert.ok(tools.slice(1).every((tool) =>
    tool.inputSchema.required.includes("toolToken") && !Object.hasOwn(tool.inputSchema.properties, "sessionId")));
  assert.equal(await ipc("register", { sessionId, cwd }, "public-token"), 401);
  const { registrationId, toolToken } = await ipc("register", { sessionId, cwd });
  const registered = { sessionId, registrationId, cursor: 0 };
  const args = { toolToken, path };
  assert.equal(await ipc("register", { sessionId, cwd }), 409);
  assert.equal(await ipc("unregister", { ...registered, registrationId: "wrong" }), 409);
  assert.match((await call("read_file", { path })).content[0].text, /toolToken/);
  assert.equal((await call("read_file", { path, sessionId })).isError, true);
  assert.match((await call("read_file", { ...args, cwd: "/" })).content[0].text, /Argumentos no válidos/);
  const large = await call("write_file", { ...args, content: "á".repeat(40_000) });
  assert.equal(large.isError, true);
  assert.match(large.content[0].text, /65536 bytes/);
  const read = await call("read_file", { ...args, offset: 2, limit: 1 });
  assert.equal(read.content[0].text, "2\tdos");
  const updates = await ipc("poll", registered);
  assert.deepEqual(updates.events.map((event) => event.type), ["started", "running", "finished"]);
  assert.equal(updates.events[0].permissionDeadline, undefined);
  assert.equal(updates.events[2].failed, false);
  assert.equal(updates.activity.activeCalls, 0);
  assert.equal(typeof updates.activity.lastCallAt, "number");
  const status = await ipc("status", { sessionId, registrationId });
  assert.equal(status.activeCalls, 0);
  assert.equal(status.lastCallAt, updates.activity.lastCallAt);
  await ipc("unregister", { ...registered, cursor: updates.cursor });
  assert.equal(await ipc("status", { sessionId, registrationId }), 409);
  assert.equal((await call("read_file", args)).isError, true);
});

test("MCP rejects denied, expired and unregistered tool approvals", async (t) => {
  const { cwd, ipc, call } = await fixture(t);
  const sessionId = "permission-test";
  const { registrationId, toolToken } = await ipc("register", { sessionId, cwd });
  const registration = { sessionId, registrationId };
  const args = { toolToken, path: "blocked.txt", content: "should not be written" };
  const write = call("write_file", args);
  const queued = await ipc("poll", { ...registration, cursor: 0 });
  const toolCallId = queued.events[0].toolCallId;
  assert.equal(queued.events[0].type, "started");
  assert.equal(fs.existsSync(join(cwd, args.path)), false);
  assert.deepEqual(await ipc("decision", { ...registration, toolCallId, allowed: false }), { accepted: true });
  assert.match((await write).content[0].text, /Permiso rechazado en T3 Code/);

  const expiry = await fixture(t, 1);
  const expiring = await expiry.ipc("register", { sessionId, cwd: expiry.cwd });
  const expiryRegistration = { sessionId, registrationId: expiring.registrationId };
  const expired = await expiry.call("write_file", { ...args, toolToken: expiring.toolToken });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /tiempo de espera/);
  const updates = await expiry.ipc("poll", { ...expiryRegistration, cursor: 0 });
  assert.deepEqual(updates.events.map((event) => event.type), ["started", "finished"]);
  const late = await expiry.ipc("decision", { ...expiryRegistration, toolCallId: updates.events[0].toolCallId, allowed: true });
  assert.deepEqual(late, { accepted: false });
  assert.equal(fs.existsSync(join(expiry.cwd, args.path)), false);

  const pending = call("write_file", args);
  const next = await ipc("poll", { ...registration, cursor: queued.cursor });
  assert.deepEqual(next.events.map((event) => event.type), ["finished", "started"]);
  const closed = await ipc("unregister", { ...registration, cursor: next.cursor });
  assert.equal(closed.events[0].type, "finished");
  assert.equal(closed.events[0].failed, true);
  assert.equal((await pending).isError, true);
  assert.deepEqual(await ipc("decision", { ...registration, toolCallId: next.events[1].toolCallId, allowed: true }), { accepted: false });
  assert.equal(fs.existsSync(join(cwd, args.path)), false);
});

function observeRegistrations(t, daemon) {
  const tokens = new Map();
  const register = daemon.tools.register.bind(daemon.tools);
  t.mock.method(daemon.tools, "register", (sessionId, cwd) => {
    const result = register(sessionId, cwd);
    if ("toolToken" in result) tokens.set(sessionId, result.toolToken);
    return result;
  });
  return async (sessionId, previous) => {
    const end = Date.now() + 1000;
    while (!tokens.has(sessionId) || tokens.get(sessionId) === previous) {
      assert.ok(Date.now() < end, "The agent did not register the session");
      await delay(10);
    }
    return tokens.get(sessionId);
  };
}

test("the ACP agent relays MCP tools, skips text tool execution and cleans up on cancel and EOF", async (t) => {
  const { daemon, cwd, stateDir, ipcPort, call } = await fixture(t);
  const waitForRegistration = observeRegistrations(t, daemon);
  const client = spawnAcpAgent({ env: {
    DOTS_ACP_FAKE_DELAY_MS: "1200", DOTS_BACKEND: "chatgpt", DOTS_TRANSPORT: "browser", DOTS_TOOLS: "1",
    DOTS_MCP_TOOLS: "1", DOTS_IPC_PORT: String(ipcPort), DOTS_IPC_TOKEN: daemon.ipcToken, DOTS_CONFIG_DIR: stateDir,
  } });
  t.after(() => client.close());
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await client.call("session/new", { cwd, mcpServers: [] });
  const prompt = (text) => client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  const list = (toolToken) => call("list_dir", { toolToken });
  const askWrite = (toolToken, path) => call("write_file", { toolToken, path, content: "via MCP" });
  const getPermission = () => client.waitForRequest("session/request_permission");
  const block = '```tool\n{"name":"write_file","path":"text.txt","content":"wrong transport"}\n```';
  const first = prompt(block);
  const firstToken = await waitForRegistration(sessionId);
  const permissionAsked = getPermission();
  const writing = askWrite(firstToken, "approved.txt");
  const request = await permissionAsked;
  assert.equal(request.params.sessionId, sessionId);
  assert.equal(request.params.toolCall.rawInput.path, "approved.txt");
  assert.equal(fs.existsSync(join(cwd, "approved.txt")), false);
  const toolCallId = request.params.toolCall.toolCallId;
  client.respond(request.id, { outcome: { outcome: "selected", optionId: "allow" } });
  const written = await writing;
  assert.match(written.content[0].text, /escrito approved.txt/);
  assert.equal(fs.readFileSync(join(cwd, "approved.txt"), "utf8"), "via MCP");
  assert.equal((await first).stopReason, "end_turn");
  const updates = client.notifications.map((note) => note.params?.update);
  const output = updates.filter((u) => u?.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.ok(output.includes(`Usa las herramientas MCP de dots-acp (list_dir, read_file, search, write_file, edit_file, run, gh) con toolToken=${firstToken}`));
  assert.ok(!output.includes(sessionId));
  assert.ok(output.endsWith(block));
  assert.ok(!output.includes("Para usar una, escribe un bloque"));
  assert.equal(fs.existsSync(join(cwd, "text.txt")), false);
  assert.deepEqual(updates.filter((u) => u?.toolCallId === toolCallId).map((u) => [u.sessionUpdate, u.status]), [
    ["tool_call", "pending"], ["tool_call_update", "in_progress"], ["tool_call_update", "completed"],
  ]);
  assert.equal((await list(firstToken)).isError, true);

  const second = prompt("cancel this turn");
  const secondToken = await waitForRegistration(sessionId, firstToken);
  assert.equal((await list(firstToken)).isError, true);
  const toCancel = getPermission();
  const cancelledWrite = askWrite(secondToken, "cancelled.txt");
  const cancelledRequest = await toCancel;
  client.notify("session/cancel", { sessionId });
  assert.equal((await cancelledWrite).isError, true);
  assert.equal((await second).stopReason, "cancelled");
  assert.ok(client.notifications.some((note) => note.params?.update?.toolCallId === cancelledRequest.params.toolCall.toolCallId && note.params.update.status === "failed"));
  client.respond(cancelledRequest.id, { outcome: { outcome: "cancelled" } });
  assert.equal((await list(secondToken)).isError, true);
  assert.equal(fs.existsSync(join(cwd, "cancelled.txt")), false);

  const closingTurn = prompt("close during this turn").catch(() => undefined);
  const closingToken = await waitForRegistration(sessionId, secondToken);
  const beforeClose = getPermission();
  const abandonedWrite = askWrite(closingToken, "abandoned.txt");
  await beforeClose;
  assert.equal((await client.close()).code, 0);
  await closingTurn;
  assert.equal((await abandonedWrite).isError, true);
  assert.equal((await list(closingToken)).isError, true);
  assert.equal(fs.existsSync(join(cwd, "abandoned.txt")), false);
  client.assertStdoutPure();
});

test("the ACP agent waits for active MCP tool calls and post-tool cooldown before ending a turn", async (t) => {
  const { daemon, cwd, stateDir, ipcPort, call } = await fixture(t);
  const waitForRegistration = observeRegistrations(t, daemon);
  const client = spawnAcpAgent({ env: {
    DOTS_ACP_FAKE_DELAY_MS: "80", DOTS_MCP_TOOL_QUIET_MS: "220", DOTS_BACKEND: "chatgpt",
    DOTS_TRANSPORT: "browser", DOTS_TOOLS: "1", DOTS_MCP_TOOLS: "1",
    DOTS_IPC_PORT: String(ipcPort), DOTS_IPC_TOKEN: daemon.ipcToken, DOTS_CONFIG_DIR: stateDir,
  } });
  t.after(() => client.close());
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await client.call("session/new", { cwd, mcpServers: [] });
  let turnResolved = false;
  const turn = client.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Voy a comprobar el archivo." }],
  }).then((res) => {
    turnResolved = true;
    return res;
  });

  const toolToken = await waitForRegistration(sessionId);
  const permissionAsked = client.waitForRequest("session/request_permission");
  const writeCall = call("write_file", { toolToken, path: "held.txt", content: "waited" });
  const req = await permissionAsked;

  // Hold the MCP tool call active past DOTS_ACP_FAKE_DELAY_MS (80ms) -> turn MUST stay open.
  await delay(180);
  assert.equal(turnResolved, false, "ACP turn must not end while MCP tool call is active");

  client.respond(req.id, { outcome: { outcome: "selected", optionId: "allow" } });
  const writeRes = await writeCall;
  assert.equal(writeRes.isError, undefined);
  const finishedAt = Date.now();

  // Turn must still wait DOTS_MCP_TOOL_QUIET_MS (220ms) after the tool finished.
  await delay(100);
  assert.equal(turnResolved, false, "ACP turn must wait for DOTS_MCP_TOOL_QUIET_MS after tool completion");

  const result = await turn;
  const waitedAfterTool = Date.now() - finishedAt;
  assert.equal(result.stopReason, "end_turn");
  assert.ok(waitedAfterTool >= 190, `Expected >=190ms post-tool wait, got ${waitedAfterTool}ms`);
  assert.equal(fs.readFileSync(join(cwd, "held.txt"), "utf8"), "waited");
  assert.equal((await client.close()).code, 0);
  client.assertStdoutPure();
});

for (const configuredBy of ["environment", "config.json"]) {
  test(`F.R.I.D.A.Y forwards the turn token in MCP Events text (${configuredBy})`, async (t) => {
    const stateDir = fs.mkdtempSync(join(tmpdir(), "dots-mcp-events-"));
    const toolToken = "A".repeat(32);
    if (configuredBy === "config.json") {
      fs.writeFileSync(join(stateDir, "config.json"), JSON.stringify({ transport: "mcp-events" }));
    }
    // Stub the daemon IPC boundary in the ACP process. No HTTP server or browser is needed.
    const mockIpc = `globalThis.fetch = async (url, { body, signal }) => {
      switch (new URL(url).pathname) {
        case "/tools/register":
          return Response.json({ registrationId: "ipc-id", toolToken: ${JSON.stringify(toolToken)} });
        case "/tools/poll":
          if (signal.aborted) throw signal.reason;
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        case "/tools/unregister":
          return Response.json({ cursor: 0, events: [] });
        case "/prompt": {
          const parsed = JSON.parse(body);
          return new Response(JSON.stringify({ text: JSON.stringify({ text: parsed.text, toolToken: parsed.toolToken }), done: true }) + "\\n");
        }
        default:
          throw new Error("Unexpected IPC URL");
      }
    };`;
    const client = spawnAcpAgent({ env: {
      DOTS_BACKEND: "chatgpt", DOTS_TRANSPORT: configuredBy === "environment" ? "mcp-events" : undefined,
      DOTS_TOOLS: "1", DOTS_MCP_TOOLS: "1", DOTS_IPC_TOKEN: "local-test-token-1234567890",
      DOTS_DATA_DIR: stateDir, DOTS_CONFIG_DIR: stateDir,
      NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(mockIpc).toString("base64")}`,
    } });
    t.after(async () => {
      await client.close();
      fs.rmSync(stateDir, { force: true, recursive: true });
    });
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await client.call("session/new", { cwd: stateDir, mcpServers: [] });
    const text = "Friday, lista el proyecto.";
    const result = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal(result.stopReason, "end_turn");
    const forwarded = JSON.parse(client.notifications.find((note) => note.params?.update?.sessionUpdate === "agent_message_chunk").params.update.content.text);
    assert.equal(forwarded.toolToken, toolToken);
    assert.ok(!forwarded.text.includes(toolToken));
    assert.ok(forwarded.text.includes("data.toolToken"));
    assert.ok(forwarded.text.endsWith(text));
    assert.ok(!forwarded.text.includes(sessionId));
  });
}
