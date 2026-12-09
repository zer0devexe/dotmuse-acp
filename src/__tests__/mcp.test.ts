import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { sign, verifySignature, secretKey, verifyCallback, deliver, postSigned, MAX_PAYLOAD } from "../mcp/webhook.js";
import { Daemon, loadOrCreateToken, loadOrCreateIpcToken, isBlockedAddress } from "../mcp/daemon.js";
import { promptViaDaemon } from "../mcp/client.js";

process.env.DOTS_ALLOW_HTTP_CALLBACK = "1";
const SECRET = "whsec_" + randomBytes(32).toString("base64");

test("secret validation", () => {
  assert.equal(secretKey(SECRET).length, 32);
  assert.throws(() => secretKey("abc"));
  assert.throws(() => secretKey("whsec_" + randomBytes(10).toString("base64")));
  assert.throws(() => secretKey("whsec_" + randomBytes(65).toString("base64")));
});

test("the public MCP token requires at least 24 characters", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-token-"));
  const original = process.env.DOTS_MCP_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.DOTS_MCP_TOKEN;
    else process.env.DOTS_MCP_TOKEN = original;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  for (const token of ["", "x".repeat(23), "   short-test-token   "]) {
    process.env.DOTS_MCP_TOKEN = token;
    assert.throws(() => loadOrCreateToken(stateDir), /DOTS_MCP_TOKEN.*24 caracteres/);
  }
  const token = "x".repeat(24);
  process.env.DOTS_MCP_TOKEN = token;
  assert.deepEqual(loadOrCreateToken(stateDir), { token, created: false });
  const file = path.join(stateDir, "mcp-token");
  assert.equal(fs.existsSync(file), false);

  delete process.env.DOTS_MCP_TOKEN;
  const generated = loadOrCreateToken(stateDir);
  assert.equal(generated.created, true);
  assert.ok(generated.token.length >= 24);
  assert.deepEqual(loadOrCreateToken(stateDir), { token: generated.token, created: false });
  fs.writeFileSync(file, "short-test-token\n");
  assert.throws(() => loadOrCreateToken(stateDir), /mcp-token.*24 caracteres/);
});

test("Standard Webhooks signature", () => {
  const body = '{"a":1}';
  const expected = "v1," + createHmac("sha256", secretKey(SECRET)).update(`evt_1.1700000000.${body}`).digest("base64");
  assert.equal(sign(SECRET, "evt_1", 1700000000, body), expected);
  assert.ok(verifySignature(SECRET, "evt_1", "1700000000", body, `v1,bogus ${expected}`, { nowSec: 1700000000 }));
  assert.ok(!verifySignature(SECRET, "evt_1", "1700000000", body + " ", expected, { nowSec: 1700000000 }));
});

type Got = { headers: http.IncomingHttpHeaders; body: string };
function fakeCallback(behave: (j: any, res: http.ServerResponse) => void, got: Got[] = []) {
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      got.push({ headers: req.headers, body: b });
      const h = req.headers;
      assert.ok(verifySignature(SECRET, String(h["webhook-id"]), String(h["webhook-timestamp"]), b, String(h["webhook-signature"])));
      behave(JSON.parse(b), res);
    });
  });
  return new Promise<{ url: string; srv: http.Server; got: Got[] }>((r) => srv.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(srv.address() as any).port}/cb`, srv, got })));
}
const echo = (j: any, res: http.ServerResponse) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ challenge: j.challenge }));

test("verification challenge", async () => {
  const ok = await fakeCallback(echo);
  assert.equal(await verifyCallback(ok.url, SECRET, "sub_x"), null);
  assert.equal(JSON.parse(ok.got[0].body).type, "verification");
  assert.equal(ok.got[0].headers["x-mcp-subscription-id"], "sub_x");
  const bad = await fakeCallback((_j, res) => res.writeHead(200).end('{"challenge":"nope"}'));
  assert.equal(await verifyCallback(bad.url, SECRET, "sub_x"), "challenge_failed");
  const slow = await fakeCallback(() => {});
  assert.equal(await verifyCallback(slow.url, SECRET, "sub_x", 200), "timeout");
  for (const s of [ok, bad, slow]) { s.srv.closeAllConnections(); s.srv.close(); }
});

test("event/reply round trip", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-acp-"));
  const d = new Daemon({ token: "tok", stateDir, mcpPort: 0, ipcPort: 0, host: "127.0.0.1", retryBaseMs: 10 });
  const { mcpPort, ipcPort } = await d.start();
  const rpc = async (method: string, params: any, auth = "/mcp/tok") => {
    const r = await fetch(`http://127.0.0.1:${mcpPort}${auth}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.status === 200 ? r.json() : r.status;
  };
  assert.equal(await rpc("tools/list", {}, "/mcp/wrong"), 401);
  const init: any = await rpc("initialize", { protocolVersion: "2025-03-26" });
  assert.deepEqual(init.result.capabilities.events, {});
  const list: any = await rpc("events/list", {});
  assert.equal(list.result.events[0].name, "t3.prompt");
  assert.deepEqual(list.result.events[0].payloadSchema.properties.toolToken, { type: "string" });

  // No subscription -> clear error
  const ac = new AbortController();
  await assert.rejects(async () => { for await (const _ of promptViaDaemon("s", "t0", "hi", ac.signal, ipcPort, d.ipcToken)); }, /suscripción/);

  // The fake ChatGPT: echoes challenges, and answers t3.prompt events by calling t3_reply twice.
  const cb = await fakeCallback((j, res) => {
    if (j.type === "verification") return echo(j, res);
    res.writeHead(202).end();
    const { sessionId, turnId, text } = j.data;
    assert.equal(j.name, "t3.prompt");
    setTimeout(async () => {
      await rpc("tools/call", { name: "t3_reply", arguments: { sessionId, turnId, text: "eco: ", done: false } });
      await rpc("tools/call", { name: "t3_reply", arguments: { sessionId, turnId, text, done: true } });
    }, 20);
  });
  const failSub: any = await rpc("events/subscribe", { name: "t3.prompt", arguments: {}, delivery: { mode: "webhook", url: cb.url, secret: "bad" }, cursor: null });
  assert.equal(failSub.error.code, -32602);
  const sub: any = await rpc("events/subscribe", { name: "t3.prompt", arguments: {}, delivery: { mode: "webhook", url: cb.url, secret: SECRET }, cursor: null, ttlMs: 3600_000 });
  assert.match(sub.result.id, /^sub_/);
  assert.ok(sub.result.refreshBefore);
  assert.ok(JSON.parse(fs.readFileSync(path.join(stateDir, "subscriptions.json"), "utf8")).length === 1);

  const tok = "T".repeat(32);
  let out = "";
  for await (const m of promptViaDaemon("sess1", "turn1", "hola", new AbortController().signal, ipcPort, d.ipcToken, tok)) out += m.text;
  assert.equal(out, "eco: hola");
  // IPC without the token is rejected
  await assert.rejects(async () => { for await (const _ of promptViaDaemon("s", "t9", "x", new AbortController().signal, ipcPort, "wrong")); }, /token IPC/);
  const ev = cb.got.find((g) => g.body.includes("t3.prompt"))!;
  assert.equal(ev.headers["webhook-id"], JSON.parse(ev.body).eventId);
  assert.equal(JSON.parse(ev.body).data.toolToken, tok);

  // reply after the turn ended is rejected as a tool error
  const late: any = await rpc("tools/call", { name: "t3_reply", arguments: { sessionId: "sess1", turnId: "turn1", text: "x", done: true } });
  assert.equal(late.result.isError, true);

  // persisted subscriptions reload
  assert.equal(new Daemon({ token: "tok", stateDir, mcpPort: 0, ipcPort: 0 }).activeSubs().length, 1);
  assert.deepEqual((await rpc("events/unsubscribe", { name: "t3.prompt", arguments: {}, delivery: { mode: "webhook", url: cb.url } }) as any).result, {});
  assert.equal(d.activeSubs().length, 0);
  cb.srv.closeAllConnections(); cb.srv.close();
  await d.close();
});

test("verifySignature rejects expired and malformed timestamps", () => {
  const body = "{}";
  const now = Math.floor(Date.now() / 1000);
  assert.ok(verifySignature(SECRET, "evt_2", now, body, sign(SECRET, "evt_2", now, body)));
  const old = now - 301;
  assert.ok(!verifySignature(SECRET, "evt_2", old, body, sign(SECRET, "evt_2", old, body)));
  assert.ok(verifySignature(SECRET, "evt_2", old, body, sign(SECRET, "evt_2", old, body), { maxAgeSec: 600 }));
  for (const bad of ["NaN", "abc", "1.5", "", "1e9"]) {
    assert.ok(!verifySignature(SECRET, "evt_2", bad, body, sign(SECRET, "evt_2", Number(bad), body), { nowSec: Number(bad) || now }));
  }
  assert.ok(!verifySignature(SECRET, "evt_2", NaN, body, sign(SECRET, "evt_2", NaN, body)));
});

test("DOTS_IPC_TOKEN must be at least 24 characters", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ipc-token-"));
  const original = process.env.DOTS_IPC_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.DOTS_IPC_TOKEN;
    else process.env.DOTS_IPC_TOKEN = original;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  process.env.DOTS_IPC_TOKEN = "short";
  assert.throws(() => loadOrCreateIpcToken(stateDir), /DOTS_IPC_TOKEN.*24 caracteres/);
  process.env.DOTS_IPC_TOKEN = "y".repeat(24);
  assert.equal(loadOrCreateIpcToken(stateDir), "y".repeat(24));
});

test("secret files are tightened to 0600", { skip: process.platform === "win32" }, (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-perm-"));
  const original = process.env.DOTS_IPC_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.DOTS_IPC_TOKEN;
    else process.env.DOTS_IPC_TOKEN = original;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  delete process.env.DOTS_IPC_TOKEN;
  const file = path.join(stateDir, "ipc-token");
  fs.writeFileSync(file, "z".repeat(32) + "\n", { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  assert.equal(loadOrCreateIpcToken(stateDir), "z".repeat(32));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const fresh = path.join(stateDir, "sub");
  const tok = loadOrCreateIpcToken(fresh);
  assert.equal(fs.statSync(path.join(fresh, "ipc-token")).mode & 0o777, 0o600);
  assert.equal(loadOrCreateIpcToken(fresh), tok);
});

test("expired subscriptions are pruned from disk", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-prune-"));
  const file = path.join(stateDir, "subscriptions.json");
  const base = { name: "t3.prompt", arguments: {}, url: "https://example.invalid/cb", secret: SECRET };
  fs.writeFileSync(file, JSON.stringify([
    { ...base, id: "sub_old", expiresAt: Date.now() - 1000 },
    { ...base, id: "sub_live", expiresAt: null },
  ]));
  const d = new Daemon({ token: "tok", ipcToken: "i".repeat(24), stateDir, mcpPort: 0, ipcPort: 0 });
  assert.deepEqual(d.activeSubs().map((s) => s.id), ["sub_live"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).map((s: any) => s.id), ["sub_live"]);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("subscribe rejects loopback/private callbacks (SSRF)", async (t) => {
  assert.ok(isBlockedAddress("127.0.0.1") && isBlockedAddress("::1") && isBlockedAddress("localhost") && isBlockedAddress("0.0.0.0"));
  assert.ok(isBlockedAddress("10.1.2.3") && isBlockedAddress("172.16.0.1") && isBlockedAddress("192.168.1.1") && isBlockedAddress("169.254.169.254"));
  assert.ok(isBlockedAddress("fc00::1") && isBlockedAddress("fe80::1") && isBlockedAddress("::ffff:127.0.0.1"));
  assert.ok(!isBlockedAddress("8.8.8.8") && !isBlockedAddress("172.32.0.1") && !isBlockedAddress("2001:4860::8888"));
  const allow = process.env.DOTS_ALLOW_HTTP_CALLBACK;
  delete process.env.DOTS_ALLOW_HTTP_CALLBACK;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ssrf-"));
  t.after(() => { process.env.DOTS_ALLOW_HTTP_CALLBACK = allow; fs.rmSync(stateDir, { recursive: true, force: true }); });
  const d = new Daemon({ token: "tok", ipcToken: "i".repeat(24), stateDir, mcpPort: 0, ipcPort: 0 });
  for (const url of ["https://127.0.0.1/x", "https://[::1]/x", "https://localhost/x", "https://10.0.0.1/x", "https://169.254.169.254/x", "not a url"]) {
    await assert.rejects(d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "webhook", url, secret: SECRET } }), (e: any) => e.code === -32602, url);
  }
});

test("/prompt validates body, rejects duplicate turns and times out", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-ipc-"));
  const d = new Daemon({ token: "tok", ipcToken: "i".repeat(24), stateDir, mcpPort: 0, ipcPort: 0, host: "127.0.0.1", retryBaseMs: 10, turnTimeoutMs: 150 });
  const { ipcPort } = await d.start();
  const cb = await fakeCallback((j, res) => j.type === "verification" ? echo(j, res) : res.writeHead(202).end());
  t.after(async () => {
    cb.srv.closeAllConnections(); cb.srv.close();
    await d.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  d.subs.set("sub_t", { id: "sub_t", name: "t3.prompt", arguments: {}, url: cb.url, secret: SECRET, expiresAt: null });
  const post = (body: unknown) => fetch(`http://127.0.0.1:${ipcPort}/prompt`, {
    method: "POST", headers: { authorization: `Bearer ${d.ipcToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  for (const bad of [{}, { sessionId: "", turnId: "t", text: "x" }, { sessionId: "s", turnId: 1, text: "x" }, { sessionId: "s", turnId: "t" }, { sessionId: "s", turnId: "t", text: "x", toolToken: "short" }, { sessionId: "s", turnId: "t", text: "x", toolToken: 123 }]) {
    assert.equal((await post(bad)).status, 400);
  }
  const first = await post({ sessionId: "s", turnId: "t", text: "hola" });
  assert.equal(first.status, 200);
  const dup = await post({ sessionId: "s", turnId: "t", text: "otra" });
  assert.equal(dup.status, 409);
  const started = Date.now();
  const text = await first.text();
  assert.match(text, /Tiempo de espera agotado/);
  assert.ok(Date.now() - started < 5000);
});

test("daemon startup reports an occupied IPC port and releases the MCP port", async (t) => {
  const occupied = await fakeCallback(echo);
  t.after(() => { occupied.srv.close(); });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-start-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const probe = await fakeCallback(echo);
  const mcpPort = (probe.srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.srv.close(() => resolve()));
  const options = { token: "public-token", ipcToken: "local-token", stateDir, mcpPort };
  const failed = new Daemon({ ...options, ipcPort: (occupied.srv.address() as { port: number }).port });
  await assert.rejects(failed.start(), { code: "EADDRINUSE" });
  const retry = new Daemon({ ...options, ipcPort: 0 });
  t.after(() => retry.close());
  assert.equal((await retry.start()).mcpPort, mcpPort);
});

test("cancelling webhook delivery stops its retry backoff", async (t) => {
  const abort = new AbortController();
  const callback = await fakeCallback((_body, res) => {
    res.writeHead(503).end();
    setTimeout(() => abort.abort(), 50);
  });
  t.after(() => { callback.srv.closeAllConnections(); callback.srv.close(); });
  const result = await deliver(callback.url, SECRET, "sub_x", "{}", "evt_x", 3, 5000, abort.signal);
  assert.equal(result.ok, false);
  assert.equal(abort.signal.aborted, true);
  assert.equal(callback.got.length, 1);
});

test("shutdown keeps accepting t3_reply on new connections for in-flight turns, refuses new turns", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-acp-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const d = new Daemon({ token: "tok", stateDir, mcpPort: 0, ipcPort: 0, host: "127.0.0.1", retryBaseMs: 10 });
  const { mcpPort, ipcPort } = await d.start();
  // Each call on a fresh connection (agent: false), as a reply arriving after shutdown began would.
  const rpc = (method: string, params: any) => new Promise<any>((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const req = http.request({ host: "127.0.0.1", port: mcpPort, path: "/mcp/tok", method: "POST", agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(JSON.parse(b)));
    });
    req.on("error", reject);
    req.end(body);
  });
  let event!: (data: any) => void;
  const gotEvent = new Promise<any>((r) => { event = r; });
  const cb = await fakeCallback((j, res) => {
    if (j.type === "verification") return echo(j, res);
    res.writeHead(202).end();
    event(j.data);
  });
  t.after(() => { cb.srv.closeAllConnections(); cb.srv.close(); });
  await rpc("events/subscribe", { name: "t3.prompt", arguments: {}, delivery: { mode: "webhook", url: cb.url, secret: SECRET }, cursor: null, ttlMs: 3600_000 });

  let out = "";
  const turn = (async () => { for await (const m of promptViaDaemon("s1", "t1", "hola", new AbortController().signal, ipcPort, d.ipcToken)) out += m.text; })();
  const { sessionId, turnId } = await gotEvent;
  const closing = d.close(5_000);
  assert.equal(d.pendingTurns(), 1);

  // A new turn is refused while draining.
  const fresh = await fetch(`http://127.0.0.1:${ipcPort}/prompt`, { method: "POST", headers: { authorization: `Bearer ${d.ipcToken}` }, body: JSON.stringify({ sessionId: "s2", turnId: "t2", text: "x" }) });
  assert.equal(fresh.status, 503);
  await fresh.body?.cancel();

  // The in-flight turn still gets its replies, each on a new connection.
  assert.equal((await rpc("tools/call", { name: "t3_reply", arguments: { sessionId, turnId, text: "eco: ", done: false } })).result.isError, undefined);
  await rpc("tools/call", { name: "t3_reply", arguments: { sessionId, turnId, text: "hola", done: true } });
  await turn;
  await closing;
  assert.equal(out, "eco: hola");
  assert.equal(d.pendingTurns(), 0);
});

test("webhook postSigned and deliver enforce payload limit, no-retry statuses (3xx/410/413), retries and pre-abort", async (t) => {
  // Payload exceeding MAX_PAYLOAD returns 413 without hitting the network.
  const oversize = await postSigned("http://127.0.0.1:1/unreachable", SECRET, "sub_1", "evt_1", "a".repeat(MAX_PAYLOAD + 1));
  assert.deepEqual(oversize, { ok: false, status: 413, error: "payload too large" });

  // Pre-aborted deliver makes zero requests.
  const preAborted = new AbortController();
  preAborted.abort();
  const skipped = await deliver("http://127.0.0.1:1/unreachable", SECRET, "sub_1", "{}", "evt_0", 3, 10, preAborted.signal);
  assert.deepEqual(skipped, { ok: false, status: 0 });

  // Non-JSON 200 response returns ok:true, json:undefined; 302 redirect and 410 Gone are NOT retried.
  let mode: "text200" | "redirect" | "gone" | "flaky" = "text200";
  let hits = 0;
  const cb = await fakeCallback((_body, res) => {
    hits++;
    if (mode === "text200") res.writeHead(200, { "content-type": "text/plain" }).end("OK");
    else if (mode === "redirect") res.writeHead(302, { location: "http://127.0.0.1/other" }).end();
    else if (mode === "gone") res.writeHead(410).end();
    else if (hits === 1) res.writeHead(502).end();
    else res.writeHead(202).end();
  });
  t.after(() => { cb.srv.closeAllConnections(); cb.srv.close(); });

  const plain = await postSigned(cb.url, SECRET, "sub_1", "evt_plain", "{}");
  assert.equal(plain.ok, true);
  assert.equal(plain.status, 200);
  assert.equal(plain.json, undefined);

  mode = "redirect";
  hits = 0;
  const redir = await deliver(cb.url, SECRET, "sub_1", "{}", "evt_redir", 3, 5);
  assert.equal(redir.ok, false);
  assert.equal(redir.status, 302);
  assert.equal(hits, 1, "redirects must not be retried");

  mode = "gone";
  hits = 0;
  const gone = await deliver(cb.url, SECRET, "sub_1", "{}", "evt_gone", 3, 5);
  assert.equal(gone.ok, false);
  assert.equal(gone.status, 410);
  assert.equal(hits, 1, "410 Gone must not be retried");

  mode = "flaky";
  hits = 0;
  const recovered = await deliver(cb.url, SECRET, "sub_1", "{}", "evt_flaky", 3, 5);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 202);
  assert.equal(hits, 2, "502 should retry and succeed on attempt 2");
});

test("isBlockedAddress blocks hex IPv6-mapped IPv4, ULA, link-local, unspecified and subdomains of localhost", () => {
  for (const blocked of [
    "sub.localhost",
    "[::1]",
    "::",
    "::ffff:7f00:1",     // 127.0.0.1 in hex
    "::ffff:a00:1",      // 10.0.0.1 in hex
    "::ffff:c0a8:101",   // 192.168.1.1 in hex
    "::ffff:a9fe:a9fe",  // 169.254.169.254 in hex
    "fd12:3456::1",
    "fe90::1",
    "febf::1",
  ]) {
    assert.equal(isBlockedAddress(blocked), true, blocked);
  }
  assert.equal(isBlockedAddress("::ffff:808:808"), false); // 8.8.8.8 in hex
  assert.equal(isBlockedAddress("example.com"), false);
});

test("loadOrCreateSecret overwrites an existing empty token file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-empty-secret-"));
  const orig = process.env.DOTS_IPC_TOKEN;
  t.after(() => {
    if (orig === undefined) delete process.env.DOTS_IPC_TOKEN;
    else process.env.DOTS_IPC_TOKEN = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.DOTS_IPC_TOKEN;
  const file = path.join(dir, "ipc-token");
  fs.writeFileSync(file, "   \n");
  const token = loadOrCreateIpcToken(dir);
  assert.ok(token.length >= 24);
  assert.equal(fs.readFileSync(file, "utf8").trim(), token);
});

test("Daemon MCP HTTP handles Bearer auth, 405, 400 parse errors, oversized payloads/batches, notifications and RPC errors", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-http-"));
  const d = new Daemon({ token: "public-bearer-token-1234", ipcToken: "i".repeat(24), stateDir, mcpPort: 0, ipcPort: 0, retryBaseMs: 5 });
  const { mcpPort, ipcPort } = await d.start();
  t.after(async () => {
    await d.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  const authHeaders = { authorization: "Bearer public-bearer-token-1234", "content-type": "application/json" };

  // Method not allowed on GET
  assert.equal((await fetch(mcpUrl, { method: "GET", headers: authHeaders })).status, 405);
  // Missing / wrong Bearer on /mcp
  assert.equal((await fetch(mcpUrl, { method: "POST", body: "{}" })).status, 401);
  // Parse error -> 400 with -32700
  const badJson = await fetch(mcpUrl, { method: "POST", headers: authHeaders, body: "{broken" });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, -32700);
  // Body > 1 MiB rejected without crashing daemon
  const hugeRes = await fetch(mcpUrl, { method: "POST", headers: authHeaders, body: "x".repeat((1 << 20) + 10) }).catch(() => null);
  if (hugeRes) assert.equal(hugeRes.status, 413);

  // Batch > 16 rejected with 413
  const bigBatch = Array.from({ length: 17 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
  assert.equal((await fetch(mcpUrl, { method: "POST", headers: authHeaders, body: JSON.stringify(bigBatch) })).status, 413);

  // initialize via Bearer returns mcp-session-id header
  const initRes = await fetch(mcpUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(initRes.status, 200);
  assert.ok(initRes.headers.get("mcp-session-id"));

  // Single notification -> 202 empty body
  const notifRes = await fetch(mcpUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notifRes.status, 202);

  // Notification with tools/call is ignored (not executed)
  const toolNotif = await fetch(mcpUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "t3_reply", arguments: {} } }),
  });
  assert.equal(toolNotif.status, 202);

  // Mixed batch: notification + server/discover + ping + unknown method + unknown tool + bad t3_reply args
  const batchRes = await fetch(mcpUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify([
      { jsonrpc: "2.0", method: "ping" },
      { jsonrpc: "2.0", id: "disc", method: "server/discover" },
      { jsonrpc: "2.0", id: "p", method: "ping" },
      { jsonrpc: "2.0", id: "unk", method: "no/such/method" },
      { jsonrpc: "2.0", id: "badtool", method: "tools/call", params: { name: "nope", arguments: {} } },
      { jsonrpc: "2.0", id: "badreply", method: "tools/call", params: { name: "t3_reply", arguments: { sessionId: 1 } } },
    ]),
  });
  assert.equal(batchRes.status, 200);
  const batch = (await batchRes.json()) as any[];
  assert.equal(batch.length, 5, "notification produces no response entry");
  assert.equal(batch[0].id, "disc");
  assert.equal(batch[0].result.resultType, "complete");
  assert.deepEqual(batch[1].result, {});
  assert.equal(batch[2].error.code, -32601);
  assert.equal(batch[3].error.code, -32602);
  assert.equal(batch[4].result.isError, true);

  // IPC error routes: GET /status, non-POST 404, invalid JSON 400, array JSON 400, unknown POST 404, unknown /tools/* 404
  const ipcHeaders = { authorization: `Bearer ${d.ipcToken}`, "content-type": "application/json" };
  const stRes = await fetch(`http://127.0.0.1:${ipcPort}/status`, { headers: ipcHeaders });
  assert.equal(stRes.status, 200);
  assert.deepEqual(await stRes.json(), { subscriptions: 0 });
  assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/prompt`, { method: "DELETE", headers: ipcHeaders })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/prompt`, { method: "POST", headers: ipcHeaders, body: "{bad" })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/prompt`, { method: "POST", headers: ipcHeaders, body: "[]" })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/other`, { method: "POST", headers: ipcHeaders, body: "{}" })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/tools/unknown`, { method: "POST", headers: ipcHeaders, body: "{}" })).status, 404);
});

test("Daemon subscribe validation, re-subscribe without re-verify, 410 auto-removal and delivery failures", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-sub-"));
  const d = new Daemon({ token: "tok", ipcToken: "i".repeat(24), stateDir, mcpPort: 0, ipcPort: 0, retryBaseMs: 5, verifyTimeoutMs: 200 });
  const { ipcPort } = await d.start();
  let verifyCount = 0;
  let deliverStatus = 202;
  let challengeOk = true;
  const cb = await fakeCallback((j, res) => {
    if (j.type === "verification") {
      verifyCount++;
      return challengeOk ? echo(j, res) : res.writeHead(200).end('{"challenge":"wrong"}');
    }
    res.writeHead(deliverStatus).end();
  });
  t.after(async () => {
    cb.srv.closeAllConnections(); cb.srv.close();
    await d.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // Invalid event name and invalid delivery mode
  await assert.rejects(d.rpc("events/subscribe", { name: "other.event", delivery: { mode: "webhook", url: cb.url, secret: SECRET } }), (e: any) => e.code === -32602);
  await assert.rejects(d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "sse", url: cb.url, secret: SECRET } }), (e: any) => e.code === -32602);

  // Non-https callback rejected when DOTS_ALLOW_HTTP_CALLBACK is unset
  const prevAllow = process.env.DOTS_ALLOW_HTTP_CALLBACK;
  delete process.env.DOTS_ALLOW_HTTP_CALLBACK;
  try {
    await assert.rejects(d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "webhook", url: cb.url, secret: SECRET } }), (e: any) => e.code === -32602);
  } finally {
    process.env.DOTS_ALLOW_HTTP_CALLBACK = prevAllow;
  }

  // Verification failure -> -32015 without exposing the internal reason
  challengeOk = false;
  await assert.rejects(
    d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "webhook", url: cb.url, secret: SECRET } }),
    (e: any) => e.code === -32015 && e.data?.reason === undefined,
  );

  // Successful subscribe with null TTL, then re-subscribe with same secret skips verifyCallback
  challengeOk = true;
  verifyCount = 0;
  const sub1 = await d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "webhook", url: cb.url, secret: SECRET }, ttlMs: null });
  assert.equal(sub1.refreshBefore, null);
  assert.equal(verifyCount, 1);
  const sub2 = await d.rpc("events/subscribe", { name: "t3.prompt", delivery: { mode: "webhook", url: cb.url, secret: SECRET }, ttlMs: 1_000 });
  assert.equal(sub2.id, sub1.id);
  assert.equal(verifyCount, 1, "re-subscribing with same secret skips verification handshake");
  assert.ok(sub2.refreshBefore, "ttlMs=1000 is clamped to MIN_TTL_MS");

  // Delivery failure (500) returns clear error on /prompt while keeping subscription
  deliverStatus = 500;
  await assert.rejects(
    async () => { for await (const _ of promptViaDaemon("s", "t-fail", "hi", new AbortController().signal, ipcPort, d.ipcToken)); },
    /No se pudo entregar el evento t3\.prompt/,
  );
  assert.equal(d.activeSubs().length, 1);

  // 410 Gone removes the subscription and persists removal, returning NO_SUB_ERROR
  deliverStatus = 410;
  await assert.rejects(
    async () => { for await (const _ of promptViaDaemon("s", "t-gone", "hi", new AbortController().signal, ipcPort, d.ipcToken)); },
    /No hay ninguna suscripción activa/,
  );
  assert.equal(d.activeSubs().length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "subscriptions.json"), "utf8")), []);
});
