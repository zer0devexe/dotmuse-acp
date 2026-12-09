import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { sign, verifySignature, secretKey, verifyCallback } from "../mcp/webhook.js";
import { Daemon, loadOrCreateToken } from "../mcp/daemon.js";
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
  assert.ok(verifySignature(SECRET, "evt_1", "1700000000", body, `v1,bogus ${expected}`));
  assert.ok(!verifySignature(SECRET, "evt_1", "1700000000", body + " ", expected));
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

  let out = "";
  for await (const m of promptViaDaemon("sess1", "turn1", "hola", new AbortController().signal, ipcPort, d.ipcToken)) out += m.text;
  assert.equal(out, "eco: hola");
  // IPC without the token is rejected
  await assert.rejects(async () => { for await (const _ of promptViaDaemon("s", "t9", "x", new AbortController().signal, ipcPort, "wrong")); }, /token IPC/);
  const ev = cb.got.find((g) => g.body.includes("t3.prompt"))!;
  assert.equal(ev.headers["webhook-id"], JSON.parse(ev.body).eventId);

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

test("expired subscription is revived on successful delivery, removed on 410", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-acp-"));
  let gone = false;
  const cb = await fakeCallback((j, res) => {
    if (gone) return res.writeHead(410).end();
    res.writeHead(202).end();
    const { sessionId, turnId, text } = j.data;
    setTimeout(() => fetch(`http://127.0.0.1:${ports.mcpPort}/mcp/tok`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_reply", arguments: { sessionId, turnId, text, done: true } } }) }), 10);
  });
  const old = Date.now() - 1000;
  fs.writeFileSync(path.join(stateDir, "subscriptions.json"), JSON.stringify([
    { id: "sub_old", name: "t3.prompt", arguments: {}, url: cb.url, secret: SECRET, expiresAt: old - 5000 },
    { id: "sub_new", name: "t3.prompt", arguments: {}, url: cb.url, secret: SECRET, expiresAt: old },
  ]));
  const d = new Daemon({ token: "tok", stateDir, mcpPort: 0, ipcPort: 0, host: "127.0.0.1", retryBaseMs: 1 });
  const ports = await d.start();
  assert.equal(d.activeSubs().length, 0);
  let out = "";
  for await (const m of promptViaDaemon("s", "t1", "hola", new AbortController().signal, ports.ipcPort, d.ipcToken)) out += m.text;
  assert.equal(out, "hola");
  assert.deepEqual(d.activeSubs().map((s) => s.id), ["sub_new"]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(stateDir, "subscriptions.json"), "utf8")).find((s: any) => s.id === "sub_new").expiresAt > Date.now());

  // Expire it again; webhook now answers 410 -> deleted, clear error with remedy.
  d.subs.get("sub_new")!.expiresAt = old;
  gone = true;
  await assert.rejects(async () => { for await (const _ of promptViaDaemon("s", "t2", "x", new AbortController().signal, ports.ipcPort, d.ipcToken)); }, /suscripción activa.*conector MCP/s);
  assert.equal(d.subs.has("sub_new"), false);
  cb.srv.closeAllConnections(); cb.srv.close();
  await d.close();
});
