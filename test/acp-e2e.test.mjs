import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import { DIST_ENTRY_PATH } from "./helpers/acp-stdio-client.mjs";

test("compiled ACP agent streams, executes approved tools, cancels and exits over stdio", { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "dots-acp-e2e-"));
  const child = spawn(process.execPath, ["--import", new URL("./fixtures/inject-browser.mjs", import.meta.url).href, DIST_ENTRY_PATH], {
    cwd,
    env: {
      ...process.env,
      DOTS_DATA_DIR: cwd,
      DOTS_CONFIG_DIR: cwd,
      DOTS_LOG_FILE: "0",
      DOTS_BACKEND: "meta",
      DOTS_DOT_NAME: "F.R.I.D.A.Y",
      DOTS_MUSE_NAME: "J.A.R.V.I.S",
      DOTS_TRANSPORT: "browser",
      DOTS_MCP_TOOLS: "0",
      DOTS_TOOLS: "1",
      DOTS_ACP_FAKE: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill("SIGKILL");
    try {
      await closed;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });

  const updates = [];
  const permissions = [];
  const cancellations = [];
  const { agent } = client()
    .onNotification("session/update", ({ params, agent }) => {
      updates.push(params);
      if (params.update.content?.text === "Esperando cancelación") {
        cancellations.push(agent.notify("session/cancel", { sessionId: params.sessionId }));
      }
    })
    .onRequest("session/request_permission", async ({ params }) => {
      permissions.push(params);
      await assert.rejects(readFile(join(cwd, "smoke.txt")), { code: "ENOENT" });
      const allow = params.options.find(({ kind }) => kind === "allow_once");
      assert.ok(allow);
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));

  const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
  assert.equal(init.protocolVersion, PROTOCOL_VERSION);
  assert.equal(init.agentInfo.name, "dots-acp");

  const { sessionId, configOptions } = await agent.request("session/new", { cwd, mcpServers: [] });
  assert.ok(sessionId);
  assert.deepEqual(configOptions.find(({ id }) => id === "model").options, [
    { value: "dot", name: "F.R.I.D.A.Y" },
    { value: "muse", name: "J.A.R.V.I.S" },
  ]);
  const setModel = (modelId) => agent.request("session/set_model", { sessionId, modelId });
  const prompt = (text) => agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text }],
  });
  const chunks = () => updates.flatMap(({ update }) =>
    update.sessionUpdate === "agent_message_chunk" ? [update.content.text] : []);

  await setModel("friday");
  assert.equal((await prompt("Saluda desde F.R.I.D.A.Y")).stopReason, "end_turn");
  assert.deepEqual(chunks(), ["Hola desde ", "F.R.I.D.A.Y"]);

  updates.length = 0;
  await setModel("jarvis");
  assert.equal((await prompt("Escribe el archivo de prueba")).stopReason, "end_turn");
  assert.equal(await readFile(join(cwd, "smoke.txt"), "utf8"), "J.A.R.V.I.S");
  assert.equal(permissions.length, 1);
  assert.equal(permissions[0].sessionId, sessionId);
  assert.equal(permissions[0].toolCall.rawInput.name, "write_file");
  const toolUpdates = updates.map(({ update }) => update).filter(({ toolCallId }) => toolCallId);
  assert.deepEqual(toolUpdates.map(({ status }) => status), ["pending", "in_progress", "completed"]);
  assert.ok(toolUpdates.every(({ toolCallId }) => toolCallId === permissions[0].toolCall.toolCallId));
  assert.equal(chunks().join("").trim(), "Archivo escrito por J.A.R.V.I.S");

  updates.length = 0;
  assert.equal((await prompt("Espera a que cancele")).stopReason, "cancelled");
  assert.equal(cancellations.length, 1);
  await cancellations[0];
  assert.deepEqual(chunks(), ["Esperando cancelación"]);
  assert.equal((await prompt("Continúa tras cancelar")).stopReason, "end_turn");
  assert.equal(chunks().at(-1), "J.A.R.V.I.S continúa");
  assert.ok(updates.every((update) => update.sessionId === sessionId));

  child.stdin.end();
  assert.deepEqual(await closed, [0, null], stderr);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, "browser-closed.json"), "utf8")), ["meta", "chatgpt"]);
});
