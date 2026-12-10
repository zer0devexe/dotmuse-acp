// delegate / delegate_status end to end: a real ACP agent process (DOTS_ACP_FAKE=1, no browser)
// with a scripted fake assistant, and the MCP daemon on random local ports.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runDelegateTool } from "../dist/delegate.js";
import { Daemon } from "../dist/mcp/daemon.js";
import { spawnAcpAgent } from "./helpers/acp-stdio-client.mjs";

const FRIDAY = "F.R.I.D.A.Y";
const JARVIS = "J.A.R.V.I.S";
/** A message of the scripted fake assistant that calls tools. */
const tools = (...calls) => calls.map((c) => "```tool\n" + JSON.stringify(c) + "\n```").join("\n");
/** First message of a session for the scripted fake: each later send answers with the next step. */
const script = (...steps) => "SCRIPT:" + JSON.stringify(steps);

async function setup(t, env = {}) {
  const stateDir = fs.mkdtempSync(join(tmpdir(), "dots-delegate-state-"));
  const cwd = fs.mkdtempSync(join(tmpdir(), "dots-delegate-cwd-"));
  const daemon = new Daemon({ token: "public-token", ipcToken: "local-token", stateDir, mcpPort: 0, ipcPort: 0 });
  const { mcpPort, ipcPort } = await daemon.start();
  const registrations = [];
  const register = daemon.tools.register.bind(daemon.tools);
  t.mock.method(daemon.tools, "register", (sessionId, dir, delegate) => {
    const result = register(sessionId, dir, delegate);
    if (result) registrations.push({ sessionId, dir, delegate, toolToken: result.toolToken });
    return result;
  });
  const client = spawnAcpAgent({ env: {
    DOTS_ACP_FAKE_AGENT: "1", DOTS_ACP_FAKE_SHARED: "chatgpt", DOTS_BACKEND: "meta", DOTS_TRANSPORT: "browser",
    DOTS_TOOLS: "1", DOTS_MCP_TOOLS: "1", DOTS_IPC_PORT: String(ipcPort), DOTS_IPC_TOKEN: daemon.ipcToken,
    DOTS_CONFIG_DIR: stateDir, DOTS_DATA_DIR: stateDir, DOTS_DOT_NAME: FRIDAY, DOTS_MUSE_NAME: JARVIS, ...env,
  } });
  t.after(async () => {
    await client.close();
    await daemon.close();
    fs.rmSync(cwd, { force: true, recursive: true });
    fs.rmSync(stateDir, { force: true, recursive: true });
  });
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await client.call("session/new", { cwd, mcpServers: [] });
  const prompt = (text, timeoutMs = 10_000) => client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, { timeoutMs });

  const handled = new Set();
  /** The next permission request the agent sent, in arrival order. */
  async function nextPermission(timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const req = client.messages.find((m) => m.method === "session/request_permission" && Object.hasOwn(m, "id") && !handled.has(m.id));
      if (req) { handled.add(req.id); return req; }
      assert.ok(Date.now() < end, "no permission request arrived");
      await delay(10);
    }
  }
  const answer = (req, optionId = "allow") => client.respond(req.id, { outcome: { outcome: "selected", optionId } });
  const updates = () => client.notifications.filter((n) => n.method === "session/update").map((n) => ({ sessionId: n.params.sessionId, ...n.params.update }));
  /** Final text of the parent's tool call whose title starts with `prefix`. */
  function toolOutputs(prefix) {
    const ids = updates().filter((u) => u.sessionUpdate === "tool_call" && u.title.startsWith(prefix)).map((u) => u.toolCallId);
    return ids.map((id) => updates().filter((u) => u.toolCallId === id && u.content).map((u) => u.content[0].content.text).pop() ?? "");
  }
  async function waitFor(check, what, timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    while (!check()) {
      assert.ok(Date.now() < end, `timed out waiting for ${what}`);
      await delay(10);
    }
  }
  const mcp = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp/public-token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json()).result;
  };
  return { client, cwd, sessionId, prompt, nextPermission, answer, updates, toolOutputs, waitFor, registrations, mcp };
}

test("delegate with wait: the task runs in the same folder and its tools ask permission in the parent chat", async (t) => {
  const { client, cwd, sessionId, prompt, nextPermission, answer, updates, toolOutputs } = await setup(t);
  const task = script(tools({ name: "write_file", path: "api.txt", content: "API" }), "Hecho: api.txt escrito.");
  const turn = prompt(script(tools({ name: "delegate", assistant: "jarvis", task }), "Listo."));

  const ask = await nextPermission();
  assert.equal(ask.params.sessionId, sessionId);
  assert.equal(ask.params.toolCall.kind, "other");
  assert.match(ask.params.toolCall.title, /^delegate → jarvis: SCRIPT:/);
  assert.equal(ask.params.toolCall.rawInput.task, task);
  answer(ask);

  const write = await nextPermission();
  assert.equal(write.params.sessionId, sessionId, "the delegated task asks in the parent chat");
  assert.equal(write.params.toolCall.title, `${JARVIS} › write_file: api.txt`);
  assert.equal(fs.existsSync(join(cwd, "api.txt")), false);
  answer(write);

  assert.equal((await turn).stopReason, "end_turn");
  assert.equal(fs.readFileSync(join(cwd, "api.txt"), "utf8"), "API");
  const [result] = toolOutputs("delegate → jarvis");
  assert.match(result, /^\[encargo d1 · J\.A\.R\.V\.I\.S · terminado en \d+ s\]/);
  assert.match(result, /Hecho: api\.txt escrito\./);
  assert.ok(!/comparte una sola conversación/.test(result), "Muse sessions are isolated: no serialization note");
  // Everything the delegated task did shows up in the parent session, titled with its name.
  assert.ok(updates().every((u) => u.sessionId === sessionId));
  const childCall = updates().find((u) => u.sessionUpdate === "tool_call" && u.title === `${JARVIS} › write_file: api.txt`);
  assert.deepEqual(updates().filter((u) => u.toolCallId === childCall.toolCallId).map((u) => u.status), ["pending", "in_progress", "completed"]);
  // Its own text is the tool result, not part of the parent's reply.
  const said = updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.ok(!said.includes('{"name":"write_file"'));
  client.assertStdoutPure();
});

test("delegate without waiting returns an id; delegate_status reports progress and collects the result", async (t) => {
  const { prompt, nextPermission, answer, toolOutputs } = await setup(t);
  const task = script({ reply: "Modelos revisados, sin errores.", delay: 400 });
  const turn = prompt(script(
    tools({ name: "delegate", assistant: "jarvis", task, wait: false }),
    tools({ name: "delegate_status", id: "d1" }),
    tools({ name: "delegate_status", id: "d1", wait: true }),
    tools({ name: "delegate_status" }),
    "Fin.",
  ));
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  const [started] = toolOutputs("delegate → jarvis");
  assert.match(started, /Encargo d1 enviado a J\.A\.R\.V\.I\.S/);
  assert.match(started, /delegate_status \{"id": "d1", "wait": true\} antes de dar tu respuesta final/);
  const [running, finished] = toolOutputs("delegate_status: d1");
  assert.match(running, /\[encargo d1 · J\.A\.R\.V\.I\.S · (trabajando|en cola)/);
  assert.match(finished, /terminado/);
  assert.match(finished, /Modelos revisados, sin errores\./);
  const [list] = toolOutputs("delegate_status: todos");
  assert.match(list, /- d1 → J\.A\.R\.V\.I\.S: terminado/);
});

test("F.R.I.D.A.Y delegates through MCP and a F.R.I.D.A.Y task's tools are relayed to the parent chat", async (t) => {
  const { client, cwd, sessionId, prompt, nextPermission, answer, registrations, mcp, toolOutputs } = await setup(t, {
    DOTS_ACP_FAKE_DELAY_MS: "300", DOTS_MCP_TOOL_QUIET_MS: "200",
  });
  await client.call("session/set_config_option", { sessionId, configId: "model", value: "friday" });
  const turn = prompt("Friday, reparte el trabajo.");
  await waitForRegistration(registrations, sessionId);
  const parent = registrations.find((r) => r.sessionId === sessionId);
  assert.equal(parent.delegate, true);

  // F.R.I.D.A.Y (via its MCP connector) hands a task to J.A.R.V.I.S and waits for it.
  const jarvisTask = script(tools({ name: "write_file", path: "jarvis.txt", content: "J" }), "Jarvis terminó.");
  const delegated = mcp("delegate", { toolToken: parent.toolToken, assistant: "jarvis", task: jarvisTask });
  const ask = await nextPermission();
  assert.equal(ask.params.sessionId, sessionId);
  assert.equal(ask.params.toolCall.kind, "other");
  answer(ask);
  const write = await nextPermission();
  assert.equal(write.params.toolCall.title, `${JARVIS} › write_file: jarvis.txt`);
  answer(write);
  const result = await delegated;
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /Jarvis terminó\./);
  assert.equal(fs.readFileSync(join(cwd, "jarvis.txt"), "utf8"), "J");
  assert.equal((await turn).stopReason, "end_turn");

  // J.A.R.V.I.S hands a task to F.R.I.D.A.Y: F.R.I.D.A.Y's own MCP calls ask in the parent chat too.
  await client.call("session/set_config_option", { sessionId, configId: "model", value: "jarvis" });
  const second = prompt(script(tools({ name: "delegate", assistant: "friday", task: "Escribe friday.txt" }), "Ok."));
  answer(await nextPermission());
  const child = await waitForRegistration(registrations, (id) => id !== sessionId);
  assert.equal(child.delegate, "nested");
  // A delegated F.R.I.D.A.Y cannot delegate either.
  const nested = await mcp("delegate", { toolToken: child.toolToken, assistant: "jarvis", task: "x" });
  assert.equal(nested.isError, true);
  assert.match(nested.content[0].text, /no puede delegar/);
  const fridayWrite = mcp("write_file", { toolToken: child.toolToken, path: "friday.txt", content: "F" });
  const fridayAsk = await nextPermission();
  assert.equal(fridayAsk.params.sessionId, sessionId);
  assert.equal(fridayAsk.params.toolCall.title, `${FRIDAY} › write_file: friday.txt`);
  answer(fridayAsk);
  assert.match((await fridayWrite).content[0].text, /escrito friday\.txt/);
  assert.equal((await second).stopReason, "end_turn");
  const [fridayResult] = toolOutputs("delegate → friday");
  assert.match(fridayResult, /Escribe friday\.txt/);
  assert.match(fridayResult, /no uses delegate/);
  assert.equal(fs.readFileSync(join(cwd, "friday.txt"), "utf8"), "F");
});

async function waitForRegistration(registrations, match) {
  const test = typeof match === "function" ? (r) => match(r.sessionId) : (r) => r.sessionId === match;
  const end = Date.now() + 5000;
  for (;;) {
    const found = registrations.find(test);
    if (found) return found;
    assert.ok(Date.now() < end, "the agent did not register the session");
    await delay(10);
  }
}

test("a delegated task cannot delegate (maximum depth 1) and is not asked about it", async (t) => {
  const { prompt, nextPermission, answer, client, toolOutputs } = await setup(t);
  const task = script(tools({ name: "delegate", assistant: "jarvis", task: "más trabajo" }), { reply: "Resultado: ", echo: true });
  const turn = prompt(script(tools({ name: "delegate", assistant: "jarvis", task }), "Fin."));
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  const permissions = client.messages.filter((m) => m.method === "session/request_permission");
  assert.equal(permissions.length, 1, "only the parent's delegate asked");
  const [nested] = toolOutputs(`${JARVIS} › delegate`);
  assert.match(nested, /^error: .*no puede delegar \(profundidad máxima 1\)/);
  const [result] = toolOutputs("delegate → jarvis");
  assert.match(result, /no puede delegar/);
});

test("at most 2 delegated tasks at once; 'allow always' skips later prompts; the turn waits for them until the chat is cancelled", async (t) => {
  const { prompt, nextPermission, answer, client, sessionId, toolOutputs, updates, waitFor } = await setup(t);
  const slow = script({ reply: "tarde", delay: 30_000 });
  const turn = prompt(script(
    tools(
      { name: "delegate", assistant: "jarvis", task: slow, wait: false },
      { name: "delegate", assistant: "jarvis", task: slow, wait: false },
      { name: "delegate", assistant: "jarvis", task: slow, wait: false },
    ),
    "Encargados.",
    // Second prompt, after the cancel:
    tools({ name: "delegate_status" }),
    "Visto.",
  ));
  answer(await nextPermission(), "always");
  // The assistant answered, but its turn stays open while its tasks run.
  const waiting = () => updates().find((u) => u.sessionUpdate === "tool_call" && u.title.startsWith("Esperando encargos"));
  await waitFor(waiting, "the wait for the running tasks");
  assert.equal(waiting().title, "Esperando encargos: d1 → J.A.R.V.I.S, d2 → J.A.R.V.I.S");
  assert.equal(waiting().status, "in_progress");
  assert.match(waiting().content[0].content.text, /- d1 → J\.A\.R\.V\.I\.S: (en cola|trabajando)/);
  assert.equal(client.messages.filter((m) => m.method === "session/request_permission").length, 1);
  const [first, second, third] = toolOutputs("delegate → jarvis");
  assert.match(first, /Encargo d1 enviado/);
  assert.match(second, /Encargo d2 enviado/);
  assert.match(third, /^error: ya hay 2 encargos en marcha \(d1 → J\.A\.R\.V\.I\.S, d2 → J\.A\.R\.V\.I\.S\); el máximo es 2/);

  // Cancelling the chat ends the turn and stops the tasks.
  client.notify("session/cancel", { sessionId });
  assert.equal((await turn).stopReason, "cancelled");
  const end = updates().filter((u) => u.toolCallId === waiting().toolCallId).pop();
  assert.equal(end.status, "failed");
  assert.equal((await prompt("¿cómo van?")).stopReason, "end_turn");
  const [list] = toolOutputs("delegate_status: todos");
  assert.match(list, /- d1 → J\.A\.R\.V\.I\.S: cancelado/);
  assert.match(list, /- d2 → J\.A\.R\.V\.I\.S: cancelado/);
});

test("a turn that ends with tasks still running waits for them, keeps their permission prompts in the turn and hands the results back", async (t) => {
  const { prompt, nextPermission, answer, client, cwd, sessionId, updates, waitFor } = await setup(t);
  const task = script({ reply: tools({ name: "write_file", path: "api.txt", content: "API" }), delay: 300 }, "API lista en api.txt.");
  let settled = false;
  const turn = prompt(script(
    // "always" for write_file in the parent also covers its tasks.
    tools({ name: "write_file", path: "modelo.txt", content: "M" }),
    tools({ name: "delegate", assistant: "jarvis", task, wait: false }),
    "Ambos encargos están en cola; aún no he verificado nada.",
    { reply: "Integrado tras: ", echo: true },
  ));
  turn.then(() => { settled = true; });
  answer(await nextPermission(), "always");
  answer(await nextPermission());
  // The assistant's "final" answer arrived, but the turn is still open.
  await waitFor(() => updates().some((u) => u.sessionUpdate === "agent_message_chunk" && /en cola/.test(u.content.text)), "the premature answer");
  assert.equal(settled, false);
  assert.equal((await turn).stopReason, "end_turn");
  assert.equal(fs.readFileSync(join(cwd, "api.txt"), "utf8"), "API");
  // Only the parent's write_file and delegate asked: the task's write_file reused "allow always".
  assert.equal(client.messages.filter((m) => m.method === "session/request_permission").length, 2);
  const child = updates().find((u) => u.sessionUpdate === "tool_call" && u.title === "J.A.R.V.I.S › write_file: api.txt");
  assert.equal(updates().filter((u) => u.toolCallId === child.toolCallId).pop().status, "completed");
  // Progress was shown while waiting, and the results went back to the assistant.
  const wait = updates().find((u) => u.sessionUpdate === "tool_call" && u.title === "Esperando encargos: d1 → J.A.R.V.I.S");
  const last = updates().filter((u) => u.toolCallId === wait.toolCallId).pop();
  assert.equal(last.status, "completed");
  assert.match(last.content[0].content.text, /- d1 → J\.A\.R\.V\.I\.S: terminado/);
  const said = updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.match(said, /Integrado tras: \[dots-acp\] Encargos terminados:/);
  assert.match(said, /\[encargo d1 · J\.A\.R\.V\.I\.S · terminado en \d+ s\]/);
  assert.match(said, /API lista en api\.txt\./);
  assert.match(said, /Integra, verifica \(ejecuta tests\) y termina el trabajo\./);
  assert.ok(updates().every((u) => u.sessionId === sessionId));
  // Results handed back once are not resent on the next turn.
  assert.equal((await prompt("¿algo más?")).stopReason, "end_turn");
  assert.equal(updates().filter((u) => u.sessionUpdate === "tool_call" && u.title.startsWith("Esperando encargos")).length, 1);
});

test("a task finished but never collected is handed back before the turn ends", async (t) => {
  const { prompt, nextPermission, answer, updates } = await setup(t);
  const turn = prompt(script(
    tools({ name: "delegate", assistant: "jarvis", task: script("Revisión: sin errores."), wait: false }),
    { reply: "Listo.", delay: 300 },
    { reply: "Visto: ", echo: true },
  ));
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  const said = updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.match(said, /Listo\.\n\nVisto: \[dots-acp\] Encargos terminados:/);
  assert.match(said, /Revisión: sin errores\./);
  // Nothing was running anymore: no wait was shown.
  assert.ok(!updates().some((u) => u.sessionUpdate === "tool_call" && u.title.startsWith("Esperando encargos")));
});

test("a permission request the client fails is reported to the task as not run, not as rejected, and the task goes on", async (t) => {
  const { prompt, nextPermission, answer, client, toolOutputs } = await setup(t);
  const task = script(tools({ name: "write_file", path: "x.txt", content: "X" }), { reply: "Sin permiso: ", echo: true });
  const turn = prompt(script(tools({ name: "delegate", assistant: "jarvis", task }), "Fin."));
  answer(await nextPermission());
  const write = await nextPermission();
  client.respondError(write.id, { code: -32603, message: "ACP request handler failed for method 'session/request_permission'" });
  assert.equal((await turn).stopReason, "end_turn");
  const [result] = toolOutputs("delegate → jarvis");
  assert.match(result, /^\[encargo d1 · J\.A\.R\.V\.I\.S · terminado/);
  assert.match(result, /Sin permiso: .*no se pudo pedir permiso al usuario en T3 Code, así que no se ejecutó \(no es un rechazo\)/s);
});

test("cancelling a turn that waits for a task cancels the task", async (t) => {
  const { prompt, nextPermission, answer, client, sessionId, toolOutputs } = await setup(t);
  const turn = prompt(script(
    tools({ name: "delegate", assistant: "jarvis", task: script({ reply: "nunca", delay: 30_000 }) }),
    // Second prompt:
    tools({ name: "delegate_status", id: "d1" }),
    "Visto.",
  ));
  answer(await nextPermission());
  await delay(100);
  client.notify("session/cancel", { sessionId });
  assert.equal((await turn).stopReason, "cancelled");
  const [waited] = toolOutputs("delegate → jarvis");
  assert.match(waited, /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · cancelado\]/);
  assert.equal((await prompt("¿y el encargo?")).stopReason, "end_turn");
  const [status] = toolOutputs("delegate_status: d1");
  assert.match(status, /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · cancelado\]/);
});

test("an assistant whose web conversation is shared cannot delegate to itself, with or without waiting", async (t) => {
  // Every fake backend shares its chat here, like the real Dot.
  const { prompt, client, toolOutputs } = await setup(t, { DOTS_ACP_FAKE_SHARED: "chatgpt,meta" });
  const turn = prompt(script(
    tools({ name: "delegate", assistant: "jarvis", task: "x" }),
    tools({ name: "delegate", assistant: "J.A.R.V.I.S", task: "x", wait: false }),
    "Lo hago yo.",
  ));
  assert.equal((await turn).stopReason, "end_turn");
  // Refused before asking the user.
  assert.equal(client.messages.filter((m) => m.method === "session/request_permission").length, 0);
  const outputs = toolOutputs("delegate → ");
  assert.equal(outputs.length, 2);
  for (const out of outputs) {
    assert.match(out, /^error: no puedes delegarte a ti mismo: J\.A\.R\.V\.I\.S tiene una sola conversación web y este turno la está usando/);
    assert.match(out, /Hazlo tú mismo en este turno o encárgaselo a "friday" \(F\.R\.I\.D\.A\.Y\)/);
  }
});

test("Muse with a new chat of its own may still delegate to itself", async (t) => {
  const { prompt, nextPermission, answer, toolOutputs } = await setup(t, { DOTS_ACP_FAKE_SHARED: "chatgpt" });
  const turn = prompt(script(tools({ name: "delegate", assistant: "jarvis", task: script("hecho en paralelo") }), "Fin."));
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  const [result] = toolOutputs("delegate → jarvis");
  assert.match(result, /^\[encargo d1 · J\.A\.R\.V\.I\.S · terminado/);
  assert.match(result, /hecho en paralelo/);
});

test("a task that outlives DOTS_DELEGATE_TIMEOUT_MS is cancelled and reported as timed out", async (t) => {
  const { prompt, nextPermission, answer, toolOutputs } = await setup(t, { DOTS_DELEGATE_TIMEOUT_MS: "200" });
  const turn = prompt(script(tools({ name: "delegate", assistant: "jarvis", task: script({ reply: "tarde", delay: 30_000 }) }), "Fin."));
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  const [result] = toolOutputs("delegate → jarvis");
  assert.match(result, /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · tiempo agotado \(1 s\)\]/);
});

test("F.R.I.D.A.Y through MCP: delegating to itself is refused, and its turn waits for J.A.R.V.I.S and gets the results back", async (t) => {
  const { client, sessionId, prompt, nextPermission, answer, registrations, mcp, updates } = await setup(t, {
    DOTS_ACP_FAKE_DELAY_MS: "300", DOTS_MCP_TOOL_QUIET_MS: "200",
  });
  await client.call("session/set_config_option", { sessionId, configId: "model", value: "friday" });
  let settled = false;
  const turn = prompt(script("Encargos en cola; aún no he verificado nada.", { reply: "Friday integra: ", echo: true }), 15_000);
  turn.then(() => { settled = true; });
  const parent = await waitForRegistration(registrations, sessionId);

  const self = mcp("delegate", { toolToken: parent.toolToken, assistant: "friday", task: "entrena el modelo", wait: false });
  answer(await nextPermission());
  const refused = await self;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /no puedes delegarte a ti mismo: F\.R\.I\.D\.A\.Y tiene una sola conversación web/);
  assert.match(refused.content[0].text, /encárgaselo a "jarvis" \(J\.A\.R\.V\.I\.S\)/);

  const queued = mcp("delegate", { toolToken: parent.toolToken, assistant: "jarvis", task: script({ reply: "Jarvis: web lista.", delay: 500 }), wait: false });
  answer(await nextPermission());
  assert.match((await queued).content[0].text, /Encargo d1 enviado a J\.A\.R\.V\.I\.S/);

  assert.equal((await turn).stopReason, "end_turn");
  assert.equal(settled, true);
  const said = updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.match(said, /Encargos en cola/);
  // Second round of the same turn: a fresh tool token and the results of the task.
  assert.equal(registrations.filter((r) => r.sessionId === sessionId).length, 2);
  assert.match(said, /Friday integra: \[dots-acp\] Usa las herramientas MCP de dots-acp .*toolToken=/s);
  assert.match(said, /\[dots-acp\] Encargos terminados:\n\n\[encargo d1 · J\.A\.R\.V\.I\.S · terminado en \d+ s\]\n\nJarvis: web lista\./);
  const wait = updates().find((u) => u.sessionUpdate === "tool_call" && u.title === "Esperando encargos: d1 → J.A.R.V.I.S");
  assert.ok(wait, "progress was shown in the chat");
});

for (const statusWait of [false, true]) {
  test(`reciprocal shared waits are refused through ${statusWait ? "delegate_status" : "delegate"}`, async (t) => {
    const { client, cwd, sessionId, prompt, nextPermission, answer, updates, toolOutputs, waitFor } = await setup(t, {
      DOTS_MCP_TOOLS: "0", DOTS_ACP_FAKE_SHARED: "chatgpt,meta", DOTS_DELEGATE_TIMEOUT_MS: "5000",
    });
    const { sessionId: fridayId } = await client.call("session/new", { cwd, mcpServers: [] });
    await client.call("session/set_config_option", { sessionId: fridayId, configId: "model", value: "friday" });
    const jarvis = prompt(script(
      tools({ name: "delegate", assistant: "friday", task: script("Friday completó el encargo.") }), "Jarvis terminó.",
    ));
    const jarvisPermission = await nextPermission();
    assert.equal(jarvisPermission.params.sessionId, sessionId);

    const fridayScript = script(
      tools({ name: "delegate", assistant: "jarvis", task: script("Jarvis completó el encargo."), wait: !statusWait }),
      ...(statusWait ? [tools({ name: "delegate_status", id: "d1", wait: true })] : []),
      "Friday terminó.", "Friday integró el resultado.",
    );
    const friday = client.call("session/prompt", { sessionId: fridayId, prompt: [{ type: "text", text: fridayScript }] });
    const fridayPermission = await nextPermission();
    assert.equal(fridayPermission.params.sessionId, fridayId);
    answer(jarvisPermission);
    await waitFor(() => updates().some((u) => u.sessionId === sessionId && u.status === "in_progress"), "Jarvis to begin waiting");
    answer(fridayPermission);
    const results = await Promise.all([jarvis, friday]);
    assert.ok(results.every((result) => result.stopReason === "end_turn"));
    assert.match(toolOutputs(statusWait ? "delegate_status: d1" : "delegate → jarvis")[0], /^error: .*ciclo de espera entre conversaciones compartidas/);
    assert.match(toolOutputs("delegate → friday")[0], /Friday completó el encargo/);
  });
}

test("a turn keeps its original cwd and assistant through tool calls and delegation results", async (t) => {
  const { client, cwd, sessionId, prompt, nextPermission, answer, registrations, toolOutputs, updates } = await setup(t);
  const nextCwd = fs.mkdtempSync(join(tmpdir(), "dots-delegate-next-cwd-"));
  t.after(() => fs.rmSync(nextCwd, { force: true, recursive: true }));

  const turn = prompt(script(
    tools({ name: "write_file", path: "parent.txt", content: "parent" }),
    tools({ name: "delegate", assistant: "friday", task: "Comprueba el proyecto.", wait: false }),
    "Esperando resultados.",
    { reply: "Jarvis integra: ", echo: true },
  ));
  const write = await nextPermission();
  await client.call("session/load", { sessionId, cwd: nextCwd, mcpServers: [] });
  await client.call("session/set_config_option", { sessionId, configId: "model", value: "friday" });
  answer(write);
  answer(await nextPermission());
  assert.equal((await turn).stopReason, "end_turn");
  assert.equal(fs.readFileSync(join(cwd, "parent.txt"), "utf8"), "parent");
  assert.equal(fs.existsSync(join(nextCwd, "parent.txt")), false);
  assert.match(toolOutputs("delegate → friday")[0], /Encargo d1 enviado/);
  assert.ok(registrations.length > 0);
  assert.ok(registrations.every((r) => r.sessionId !== sessionId && r.dir === cwd));
  const said = updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.match(said, /Jarvis integra: \[dots-acp\] Encargos terminados:/);
  assert.match(said, /Encargo d1 de J\.A\.R\.V\.I\.S/);

  assert.equal((await prompt("Turno siguiente.")).stopReason, "end_turn");
  assert.ok(registrations.some((r) => r.sessionId === sessionId && r.dir === nextCwd));
});

function delegateHarness(run, timeoutMs) {
  const host = { depth: 0, delegations: new Map(), delegateSeq: 0 };
  const signal = new AbortController().signal;
  const deps = {
    choices: ["jarvis"], resolve: () => ({ id: "jarvis", name: JARVIS }),
    blocksInline: () => undefined, run, timeoutMs,
  };
  return {
    host,
    start: (wait) => runDelegateTool(host, { name: "delegate", assistant: "jarvis", task: "trabajo", wait }, signal, deps),
    collect: (id) => runDelegateTool(host, { name: "delegate_status", id, wait: true }, signal, deps),
  };
}

test("the delegation deadline settles a runner that ignores abort and discards late output", async () => {
  let finish;
  let runnerSignal;
  const { host, start, collect } = delegateHarness((_d, signal, hooks) => {
    runnerSignal = signal;
    hooks.started(false);
    return new Promise((resolve) => { finish = resolve; });
  }, 20);
  const timer = new AbortController();
  try {
    const result = await Promise.race([
      start(true),
      delay(1000, undefined, { signal: timer.signal }).then(() => assert.fail("delegation stayed pending after its deadline")),
    ]);
    assert.match(result, /tiempo agotado/);
    assert.equal(runnerSignal.aborted, true);
    const endedAt = host.delegations.get("d1").endedAt;
    assert.equal(typeof endedAt, "number");
    finish({ reason: "end_turn", text: "late output" });
    await delay(0);
    assert.equal(await collect("d1"), result);
    assert.equal(host.delegations.get("d1").endedAt, endedAt);
  } finally {
    timer.abort();
  }
});

test("finished uncollected delegation results are retained at capacity", async () => {
  const { host, start, collect } = delegateHarness(async (d) => ({ reason: "end_turn", text: `resultado ${d.id}` }));
  for (let i = 1; i <= 20; i++) {
    assert.match(await start(false), new RegExp(`Encargo d${i} enviado`));
    await host.delegations.get(`d${i}`).done;
  }
  assert.match(await start(false), /^error: .*Recoge los encargos terminados con delegate_status/);
  assert.equal(host.delegations.size, 20);
  assert.match(await collect("d1"), /resultado d1/);
  assert.match(await start(false), /Encargo d21 enviado/);
  assert.equal(host.delegations.size, 20);
  assert.equal(host.delegations.has("d1"), false);
  assert.match(await collect("d2"), /resultado d2/);
});

test("a cancelled delegation still counts against the limit while its runner exits", async () => {
  const host = { depth: 0, delegations: new Map(), delegateSeq: 0 };
  const turn = new AbortController();
  let finish;
  const deps = {
    resolve: () => ({ id: "target", name: "Target" }),
    choices: ["target"],
    blocksInline: () => undefined,
    maxActive: 1,
    run: () => new Promise((resolve) => { finish = resolve; }),
  };
  const call = { name: "delegate", task: "task", wait: false };
  await runDelegateTool(host, call, turn.signal, deps);
  const first = host.delegations.get("d1");
  first.abort.abort();
  await first.done;
  assert.equal(first.state, "cancelled");
  assert.match(await runDelegateTool(host, call, turn.signal, deps), /el máximo es 1/);
  finish({ reason: "cancelled", text: "" });
  await Promise.resolve();
  turn.abort();
  assert.match(await runDelegateTool(host, call, turn.signal, deps), /turno cancelado/);
  assert.equal(host.delegateSeq, 1);
});
