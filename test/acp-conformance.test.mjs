import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BIN_PATH,
  DIST_ENTRY_PATH,
  REPO_ROOT,
  parseAndValidateJsonRpcLine,
  spawnAcpAgent,
} from "./helpers/acp-stdio-client.mjs";

const PROTOCOL_VERSION = 1;

function extractAssistantText(notifications, sessionId) {
  let text = "";
  const matched = [];
  for (const note of notifications) {
    if (note.method !== "session/update") continue;
    assert.equal(
      Object.prototype.hasOwnProperty.call(note, "id"),
      false,
      "session/update must be a JSON-RPC notification (without id)",
    );
    assert.equal(typeof note.params, "object", "session/update params must be an object");
    if (note.params.sessionId !== sessionId) continue;

    matched.push(note);
    const update = note.params.update;
    assert.equal(typeof update, "object", "session/update params.update must be an object");
    assert.equal(
      typeof update.sessionUpdate,
      "string",
      "session/update params.update.sessionUpdate must be a string",
    );

    if (update.sessionUpdate === "agent_message_chunk") {
      assert.equal(
        typeof update.content,
        "object",
        "agent_message_chunk update must include a content object",
      );
      if (update.content.type === "text") {
        assert.equal(
          typeof update.content.text,
          "string",
          "agent_message_chunk text content must have a string text field",
        );
        text += update.content.text;
      }
    }
  }
  return { text, matched };
}

async function initializeAgent(client) {
  const init = await client.call("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: {
      name: "dots-acp-conformance-test",
      version: "0.1.0",
    },
  });

  assert.equal(
    typeof init.protocolVersion,
    "number",
    "initialize result.protocolVersion must be a number",
  );
  assert.equal(
    init.protocolVersion,
    PROTOCOL_VERSION,
    `Expected negotiated protocolVersion ${PROTOCOL_VERSION}`,
  );
  if (init.agentCapabilities !== undefined) {
    assert.equal(
      typeof init.agentCapabilities,
      "object",
      "initialize result.agentCapabilities must be an object",
    );
  }
  if (init.agentInfo !== undefined && init.agentInfo !== null) {
    assert.equal(typeof init.agentInfo.name, "string", "agentInfo.name must be a string");
    assert.ok(init.agentInfo.name.length > 0, "agentInfo.name must be non-empty");
    assert.equal(typeof init.agentInfo.version, "string", "agentInfo.version must be a string");
  }
  if (init.authMethods !== undefined) {
    assert.ok(Array.isArray(init.authMethods), "initialize result.authMethods must be an array");
  }

  return init;
}

describe("dots-acp ACP stdio conformance (DOTS_ACP_FAKE=1)", () => {
  test("built entrypoint and launcher exist", () => {
    assert.ok(
      fs.existsSync(DIST_ENTRY_PATH),
      `Missing ${DIST_ENTRY_PATH}; run "npm run build" first`,
    );
    assert.ok(fs.existsSync(BIN_PATH), `Missing ${BIN_PATH}`);
    if (process.platform !== "win32") fs.accessSync(BIN_PATH, fs.constants.X_OK);
  });

  test("muse launcher defaults to the Muse assistant", async () => {
    const client = spawnAcpAgent({
      binPath: join(REPO_ROOT, "bin", "muse-acp.js"),
      env: { DOTS_BACKEND: undefined },
    });
    try {
      await initializeAgent(client);
      const session = await client.call("session/new", { cwd: tmpdir(), mcpServers: [] });
      assert.equal(session.configOptions.find((option) => option.id === "model")?.currentValue, "muse");
    } finally {
      await client.close();
    }
  });

  test("rejects session/new before initialize and keeps stdout strictly JSON-RPC", async () => {
    const client = spawnAcpAgent({ lineEnding: "\r\n", env: { DOTS_ACP_FAKE: "1" } });
    try {
      const res = await client.request("session/new", {
        cwd: tmpdir(),
        mcpServers: [],
      });

      assert.equal(res.result, undefined, "Expected JSON-RPC error before initialize");
      assert.ok(res.error, "Expected error object in response before initialize");
      assert.equal(
        res.error.code,
        -32600,
        `Expected JSON-RPC -32600 Invalid Request before initialize, got ${res.error.code}`,
      );
      assert.equal(typeof res.error.message, "string");

      const exit = await client.close();
      assert.equal(exit.code, 0, `Expected clean exit code 0, got ${exit.code}`);
      client.assertStdoutPure();
    } finally {
      if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
    }
  });

  test("initialize, session/new, session/prompt echo via session/update, and stdout purity", async () => {
    const client = spawnAcpAgent({ lineEnding: "\r\n", env: { DOTS_ACP_FAKE: "1" } });
    try {
      await initializeAgent(client);

      const created = await client.call("session/new", {
        cwd: tmpdir(),
        mcpServers: [],
      });
      assert.equal(typeof created.sessionId, "string", "session/new must return string sessionId");
      assert.ok(created.sessionId.length > 0, "sessionId must be non-empty");
      const { sessionId } = created;

      // Turn 1: echo with ASCII + UTF-8/emoji characters
      const prompt1 = "Hola Dot! ACP smoke test 123 🚀";
      const startIdx1 = client.notifications.length;
      const turn1 = await client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt1 }],
      });

      assert.equal(turn1.stopReason, "end_turn", "Expected stopReason end_turn for completed prompt");

      const notes1 = client.notifications.slice(startIdx1);
      const { text: echoed1, matched: matched1 } = extractAssistantText(notes1, sessionId);
      assert.ok(
        matched1.length > 0,
        "Expected at least one session/update notification before session/prompt response",
      );
      assert.equal(
        echoed1,
        prompt1,
        "In DOTS_ACP_FAKE=1 mode, concatenated agent_message_chunk text must echo the prompt",
      );

      // Turn 2: subsequent prompt on the same session remains isolated
      const prompt2 = "Segundo turno en la misma sesión";
      const startIdx2 = client.notifications.length;
      const turn2 = await client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt2 }],
      });

      assert.equal(turn2.stopReason, "end_turn");
      const notes2 = client.notifications.slice(startIdx2);
      const { text: echoed2, matched: matched2 } = extractAssistantText(notes2, sessionId);
      assert.ok(matched2.length > 0, "Expected session/update notifications for second prompt");
      assert.equal(echoed2, prompt2, "Second prompt must echo only the second prompt text");

      // Unknown sessionId returns a JSON-RPC error rather than crashing
      const badSessionRes = await client.request("session/prompt", {
        sessionId: "unknown-session-id-for-conformance-test",
        prompt: [{ type: "text", text: "should fail" }],
      });
      assert.ok(badSessionRes.error, "Expected JSON-RPC error for unknown sessionId");
      assert.ok(Number.isInteger(badSessionRes.error.code));
      assert.equal(typeof badSessionRes.error.message, "string");

      const exit = await client.close();
      assert.equal(exit.code, 0, `Expected clean exit code 0, got ${exit.code}`);

      // Verify stdout purity: every single line emitted was valid JSON-RPC 2.0
      assert.ok(
        client.rawStdoutLines.length >= 6,
        `Expected at least 6 JSON-RPC frames on stdout, saw ${client.rawStdoutLines.length}`,
      );
      client.assertStdoutPure();
    } finally {
      if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
    }
  });

  test("session/cancel aborts an in-flight session/prompt and handles idle cancel safely", async () => {
    const client = spawnAcpAgent({
      env: {
        DOTS_ACP_FAKE: "1",
        DOTS_ACP_FAKE_DELAY_MS: "500",
      },
    });
    try {
      await initializeAgent(client);

      const { sessionId } = await client.call("session/new", {
        cwd: tmpdir(),
        mcpServers: [],
      });

      // Start an in-flight prompt
      const startIdx = client.notifications.length;
      const inFlightPrompt = client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Prompt lento que vamos a cancelar" }],
      });

      // Wait until either the first session/update arrives or 40ms elapse so the prompt is active
      await Promise.race([
        client
          .waitForNotification(
            (n) => n.method === "session/update" && n.params?.sessionId === sessionId,
            { timeoutMs: 200, fromIndex: startIdx },
          )
          .catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 40)),
      ]);

      // Send ACP session/cancel notification (must not receive a JSON-RPC response)
      client.notify("session/cancel", { sessionId });

      const cancelledResult = await inFlightPrompt;
      assert.equal(
        cancelledResult.stopReason,
        "cancelled",
        `Expected stopReason "cancelled" after session/cancel, got ${JSON.stringify(cancelledResult)}`,
      );

      // Sending session/cancel while idle must be a safe no-op
      client.notify("session/cancel", { sessionId });

      // Session must still work for subsequent prompts after cancellation
      const afterCancelPrompt = "Prompt tras cancelación";
      const afterIdx = client.notifications.length;
      const afterResult = await client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: afterCancelPrompt }],
      });

      assert.equal(afterResult.stopReason, "end_turn");
      const { text: echoedAfter, matched: matchedAfter } = extractAssistantText(
        client.notifications.slice(afterIdx),
        sessionId,
      );
      assert.ok(matchedAfter.length > 0, "Expected session/update after recovery prompt");
      assert.equal(echoedAfter, afterCancelPrompt);

      const exit = await client.close();
      assert.equal(exit.code, 0, `Expected clean exit code 0, got ${exit.code}`);
      client.assertStdoutPure();
    } finally {
      if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
    }
  });

  test("multi-session turns serialize per assistant, cancel cleanly while queued, and isolate updates", async () => {
    const client = spawnAcpAgent({
      env: {
        DOTS_ACP_FAKE: "1",
        DOTS_ACP_FAKE_DELAY_MS: "180",
      },
    });
    try {
      await initializeAgent(client);

      const { sessionId: s1 } = await client.call("session/new", { cwd: tmpdir(), mcpServers: [] });
      const { sessionId: s2 } = await client.call("session/new", { cwd: tmpdir(), mcpServers: [] });
      assert.notEqual(s1, s2);

      // Both sessions start on the default assistant ("dot"): s2 queues behind s1 and can cancel while waiting.
      const idx1 = client.notifications.length;
      const p1 = client.call("session/prompt", {
        sessionId: s1,
        prompt: [{ type: "text", text: "Prompt de sesión 1" }],
      });
      await new Promise((r) => setTimeout(r, 25));
      const p2 = client.call("session/prompt", {
        sessionId: s2,
        prompt: [{ type: "text", text: "Prompt cancelado en cola" }],
      });
      await new Promise((r) => setTimeout(r, 25));
      client.notify("session/cancel", { sessionId: s2 });

      const r2 = await p2;
      assert.equal(r2.stopReason, "cancelled");
      const r1 = await p1;
      assert.equal(r1.stopReason, "end_turn");

      const notes1 = client.notifications.slice(idx1);
      assert.equal(extractAssistantText(notes1, s1).text, "Prompt de sesión 1");
      assert.equal(extractAssistantText(notes1, s2).text, "");

      // Switch s2 to Muse: s1 (Dot) and s2 (Muse) both complete cleanly with isolated session updates.
      await client.call("session/set_config_option", { sessionId: s2, configId: "model", value: "muse" });
      assert.equal((await client.call("session/resume", { sessionId: s2, cwd: tmpdir(), mcpServers: [] })).models.currentModelId, "muse");
      assert.deepEqual(await client.call("session/set_model", { sessionId: s1, modelId: "muse" }), {});
      assert.equal((await client.call("session/resume", { sessionId: s1, cwd: tmpdir(), mcpServers: [] })).models.currentModelId, "muse");
      await client.call("session/set_model", { sessionId: s1, modelId: "dot" });
      const idx2 = client.notifications.length;
      const [resDot, resMuse] = await Promise.all([
        client.call("session/prompt", { sessionId: s1, prompt: [{ type: "text", text: "Para Dot" }] }),
        client.call("session/prompt", { sessionId: s2, prompt: [{ type: "text", text: "Para Muse" }] }),
      ]);
      assert.equal(resDot.stopReason, "end_turn");
      assert.equal(resMuse.stopReason, "end_turn");

      const notes2 = client.notifications.slice(idx2);
      assert.equal(extractAssistantText(notes2, s1).text, "Para Dot");
      assert.equal(extractAssistantText(notes2, s2).text, "Para Muse");

      const exit = await client.close();
      assert.equal(exit.code, 0, `Expected clean exit code 0, got ${exit.code}`);
      client.assertStdoutPure();
    } finally {
      if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
    }
  });
});

describe("stdout JSON-RPC 2.0 validator", () => {
  test("accepts valid JSON-RPC 2.0 responses and notifications and rejects non-JSON-RPC output", () => {
    assert.equal(
      parseAndValidateJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })).ok,
      true,
    );
    assert.equal(
      parseAndValidateJsonRpcLine(
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: {} } }),
      ).ok,
      true,
    );
    assert.equal(
      parseAndValidateJsonRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32600, message: "Invalid Request" } }),
      ).ok,
      true,
    );

    for (const badLine of [
      "",
      "[dots-acp] ACP listo (stdio)",
      "hello world",
      "[]",
      "{}",
      JSON.stringify({ id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 1 }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {}, error: { code: -1, message: "x" } }),
    ]) {
      assert.equal(
        parseAndValidateJsonRpcLine(badLine).ok,
        false,
        `Expected validator to reject: ${JSON.stringify(badLine)}`,
      );
    }
  });
});
