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

test("registerToolSession reads ipc-token from CONFIG_DIR, validates payload and ToolSessionClient relays all IPC routes", async (t) => {
  const stateDir = fs.mkdtempSync(join(tmpdir(), "dots-mcp-client-file-"));
  const origDir = process.env.DOTS_CONFIG_DIR;
  const origTok = process.env.DOTS_IPC_TOKEN;
  process.env.DOTS_CONFIG_DIR = stateDir;
  delete process.env.DOTS_IPC_TOKEN;
  t.after(() => {
    if (origDir === undefined) delete process.env.DOTS_CONFIG_DIR;
    else process.env.DOTS_CONFIG_DIR = origDir;
    if (origTok === undefined) delete process.env.DOTS_IPC_TOKEN;
    else process.env.DOTS_IPC_TOKEN = origTok;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const { registerToolSession, ToolSessionClient } = await import("../mcp/client.js");
  // Notice CONFIG_DIR was bound at module load; write to DOTS_CONFIG_DIR from the module's paths.js too.
  const { CONFIG_DIR } = await import("../paths.js");
  const tokenFile = join(CONFIG_DIR, "ipc-token");
  const hadFile = fs.existsSync(tokenFile);
  const prevContent = hadFile ? fs.readFileSync(tokenFile, "utf8") : undefined;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(tokenFile, "file-based-ipc-token-12345678\n");
  t.after(() => {
    if (hadFile && prevContent !== undefined) fs.writeFileSync(tokenFile, prevContent);
    else fs.rmSync(tokenFile, { force: true });
  });

  const validToken = "A".repeat(32);
  let registerPayload: unknown = { registrationId: "reg-1", toolToken: "too-short" };
  const seen: Array<{ path: string; body: any; auth: string | null }> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
    seen.push({ path: pathname, body, auth });
    switch (pathname) {
      case "/tools/register": return Response.json(registerPayload);
      case "/tools/poll": return Response.json({ cursor: 2, events: [{ type: "running", toolCallId: "tc1" }], activity: { activeCalls: 1, lastCallAt: 100 } });
      case "/tools/status": return Response.json({ activeCalls: 0, lastCallAt: 200 });
      case "/tools/decision": return Response.json({ accepted: true });
      case "/tools/result": return Response.json({ accepted: true });
      case "/tools/unregister": return Response.json({ cursor: 2, events: [], activity: { activeCalls: 0, lastCallAt: 250 } });
      default: return new Response("Bad Gateway", { status: 502 });
    }
  });

  // Invalid toolToken in registration response is rejected.
  await assert.rejects(registerToolSession("s1", process.cwd(), true), /Respuesta de registro IPC no válida/);

  // Valid registration succeeds using ipc-token from disk.
  registerPayload = { registrationId: "reg-1", toolToken: validToken };
  const client = await registerToolSession("s1", process.cwd(), true, true);
  assert.ok(client instanceof ToolSessionClient);
  assert.equal(client.toolToken, validToken);
  assert.equal(seen.at(-1)?.auth, "Bearer file-based-ipc-token-12345678");

  const sig = new AbortController().signal;
  const events = await client.poll(sig);
  assert.equal(events.length, 1);
  const act1 = client.activity;
  assert.deepEqual(act1, { activeCalls: 1, lastCallAt: 100 });
  act1.activeCalls = 999; // mutating snapshot must not mutate internal activity
  assert.equal(client.activity.activeCalls, 1);

  assert.deepEqual(await client.status(sig), { activeCalls: 0, lastCallAt: 200 });
  assert.deepEqual(await client.status(), { activeCalls: 0, lastCallAt: 200 });
  assert.equal(await client.decide("tc1", true, sig), true);
  assert.equal(await client.result("tc1", "ok", false, sig), true);
  assert.deepEqual(await client.unregister(), []);
  assert.equal(seen.at(-1)?.body.cursor, 2, "unregister passes updated cursor from poll");
  assert.deepEqual(client.activity, { activeCalls: 0, lastCallAt: 250 });

  // Non-JSON HTTP error falls back to status text in error message.
  const badClient = new ToolSessionClient("tok", { sessionId: "s1", registrationId: "r" }, validToken, 9999);
  t.mock.method(globalThis, "fetch", async () => new Response("gateway error", { status: 502 }));
  await assert.rejects(badClient.status(), /IPC status: HTTP 502/);
});

test("promptViaDaemon handles network failures, non-401 errors, split NDJSON chunks and aborts", async (t) => {
  const { promptViaDaemon } = await import("../mcp/client.js");

  // Network failure when not aborted -> clear error
  t.mock.method(globalThis, "fetch", async () => { throw new Error("ECONNREFUSED"); });
  await assert.rejects(async () => {
    for await (const _ of promptViaDaemon("s", "t", "hi", new AbortController().signal, 1, "tok"));
  }, /No se puede contactar con el daemon/);

  // Network failure when already aborted -> returns cleanly without throwing
  const aborted = new AbortController();
  aborted.abort();
  const collected: unknown[] = [];
  for await (const c of promptViaDaemon("s", "t", "hi", aborted.signal, 1, "tok")) collected.push(c);
  assert.deepEqual(collected, []);

  // Non-401 HTTP failure (e.g. 409)
  t.mock.method(globalThis, "fetch", async () => new Response("conflict", { status: 409 }));
  await assert.rejects(async () => {
    for await (const _ of promptViaDaemon("s", "t", "hi", new AbortController().signal, 1, "tok"));
  }, /daemon respondió 409/);

  // Split chunks + blank lines across ReadableStream boundaries
  const enc = new TextEncoder();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('{"text":"ho'));
      controller.enqueue(enc.encode('la","done":false}\n\n{"text":"!","done":true}\n'));
      controller.close();
    },
  })));
  let text = "";
  for await (const c of promptViaDaemon("s", "t", "hi", new AbortController().signal, 1, "tok")) text += c.text;
  assert.equal(text, "hola!");

  // Stream error while aborted mid-stream -> exits silently
  const midAbort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull() {
      midAbort.abort();
      throw new Error("aborted stream");
    },
  })));
  const midChunks: unknown[] = [];
  for await (const c of promptViaDaemon("s", "t", "hi", midAbort.signal, 1, "tok")) midChunks.push(c);
  assert.deepEqual(midChunks, []);
});
