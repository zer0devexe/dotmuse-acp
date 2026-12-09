import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("automatic text fallback logs the missing credential, transport or daemon error", async (t) => {
  const stateDir = fs.mkdtempSync(join(tmpdir(), "dots-mcp-client-"));
  process.env.DOTS_CONFIG_DIR = stateDir;
  process.env.DOTS_LOG_FILE = "0";
  delete process.env.DOTS_IPC_TOKEN;
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const { registerToolSession } = await import("../mcp/client.js");
  const stderr = t.mock.method(console, "error", () => {});
  let response: () => Promise<Response> = () => Promise.reject(new Error("fetch failed", { cause: new Error("ECONNREFUSED") }));
  const fetch = t.mock.method(globalThis, "fetch", () => response());

  assert.equal(await registerToolSession("session", process.cwd(), false), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  assert.match(stderr.mock.calls.at(-1)?.arguments.join(" ") ?? "", /herramientas por texto.*Falta el token IPC/);

  process.env.DOTS_IPC_TOKEN = "private-ipc-test-token";
  assert.equal(await registerToolSession("session", process.cwd(), false), undefined);
  assert.match(stderr.mock.calls.at(-1)?.arguments.join(" ") ?? "", /herramientas por texto.*ECONNREFUSED/);

  response = async () => Response.json({ error: "Sesión en uso" }, { status: 409 });
  assert.equal(await registerToolSession("session", process.cwd(), false), undefined);
  assert.match(stderr.mock.calls.at(-1)?.arguments.join(" ") ?? "", /herramientas por texto.*Sesión en uso/);
  const logged = stderr.mock.callCount();
  await assert.rejects(registerToolSession("session", process.cwd(), true), /Sesión en uso/);
  assert.equal(stderr.mock.callCount(), logged);
  assert.ok(!JSON.stringify(stderr.mock.calls.map((call) => call.arguments)).includes(process.env.DOTS_IPC_TOKEN));
});

test("a prompt stream that ends without a terminal message is an error", async (t) => {
  const { promptViaDaemon } = await import("../mcp/client.js");
  t.mock.method(globalThis, "fetch", async () => new Response('{"text":"partial","done":false}\n'));
  const chunks: string[] = [];
  await assert.rejects(async () => {
    for await (const chunk of promptViaDaemon("session", "turn", "prompt", new AbortController().signal, 1, "token")) {
      chunks.push(chunk.text);
    }
  }, /antes de finalizar el turno/);
  assert.deepEqual(chunks, ["partial"]);
});
