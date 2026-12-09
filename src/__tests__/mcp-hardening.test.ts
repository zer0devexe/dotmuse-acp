import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Daemon, type DaemonOptions } from "../mcp/daemon.js";

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const requestStart = "POST /mcp/test-token HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n";

function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-mcp-public-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t: TestContext, options: Partial<DaemonOptions> = {}) {
  const daemon = new Daemon({
    stateDir: tempDir(t), token: "test-token", ipcToken: "ipc-test",
    mcpPort: 0, ipcPort: 0, trustLocalTunnel: false, ...options,
  });
  const { mcpPort } = await daemon.start();
  t.after(() => daemon.close());
  return { daemon, mcpPort, url: `http://${options.host ?? "127.0.0.1"}:${mcpPort}/mcp/test-token` };
}

function rawRequest(port: number, initial: string, trickleForMs = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const socket = net.createConnection(port, "127.0.0.1", () => {
      const stopAt = performance.now() + trickleForMs;
      socket.write(initial);
      if (trickleForMs > 0) {
        timer = setInterval(() => {
          // Stop writing before the server may close the socket with its timeout response.
          if (performance.now() < stopAt) socket.write("x");
          else clearInterval(timer);
        }, 25);
      }
    });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { response += chunk; });
    socket.setTimeout(3000, () => socket.destroy(new Error("MCP connection stayed open")));
    socket.on("error", reject);
    socket.on("close", () => {
      clearInterval(timer);
      resolve(response);
    });
  });
}

test("MCP caps header bytes and header count", async (t) => {
  const { mcpPort } = await start(t);
  for (const headers of [
    "X-Large: " + "x".repeat(16 << 10) + "\r\n",
    "X-Extra: x\r\n".repeat(101),
  ]) {
    const response = await rawRequest(mcpPort, requestStart + headers + "\r\n");
    assert.match(response, /^HTTP\/1\.1 431 /);
    assert.ok(response.endsWith("\r\n\r\n"));
  }
});

test("MCP rejects oversized fixed and chunked bodies", async (t) => {
  const { mcpPort, url } = await start(t);
  const oversized = (1 << 20) + 1;
  const fixed = await rawRequest(mcpPort, requestStart + `Content-Length: ${oversized}\r\nExpect: 100-continue\r\n\r\n`);
  assert.match(fixed, /^HTTP\/1\.1 413 /);
  const chunked = await rawRequest(mcpPort, requestStart + "Transfer-Encoding: chunked\r\n\r\n" +
    oversized.toString(16) + "\r\n" + "x".repeat(oversized) + "\r\n");
  assert.match(chunked, /^HTTP\/1\.1 413 /);
  const valid = await fetch(url, { method: "POST", body: ping });
  assert.deepEqual(await valid.json(), { jsonrpc: "2.0", id: 1, result: {} });
});

test("MCP times out trickling headers and bodies without interrupting RPC execution", async (t) => {
  const mcpReadTimeoutMs = 200;
  const { daemon, mcpPort, url } = await start(t, { mcpReadTimeoutMs });
  const trickleForMs = mcpReadTimeoutMs - 25;
  const [headers, body] = await Promise.all([
    rawRequest(mcpPort, requestStart + "X-Slow: ", trickleForMs),
    rawRequest(mcpPort, requestStart + "Content-Length: 1000\r\n\r\n", trickleForMs),
  ]);
  assert.match(headers, /^HTTP\/1\.1 408 /);
  assert.match(body, /^HTTP\/1\.1 408 /);
  daemon.rpc = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return {};
  };
  assert.equal((await fetch(url, { method: "POST", body: ping })).status, 200);
});

test("MCP limits unauthenticated traffic per peer and ignores forwarded IPs by default", async (t) => {
  const { url } = await start(t);
  for (let i = 0; i < 30; i++) {
    const response = await fetch(url + "-wrong", { method: "POST", headers: { "cf-connecting-ip": `192.0.2.${i + 1}` } });
    assert.equal(response.status, 401);
  }
  const response = await fetch(new URL("/mcp", url), {
    method: "POST", headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(response.status, 429);
  assert.match(response.headers.get("retry-after") ?? "", /^\d+$/);

  for (const [endpoint, headers] of [
    [url, undefined],
    [new URL("/mcp", url), { authorization: "Bearer test-token" }],
  ] as const) {
    const valid = await fetch(endpoint, { method: "POST", headers, body: ping });
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { jsonrpc: "2.0", id: 1, result: {} });
  }
});

test("MCP separates clients behind an enabled local tunnel and rejects ambiguous forwarded IPs", async (t) => {
  const { url } = await start(t, { trustLocalTunnel: true });
  for (let i = 0; i < 30; i++) {
    const response = await fetch(url + "-wrong", { method: "POST", headers: { "cf-connecting-ip": "2001:0db8::1" } });
    assert.equal(response.status, 401);
  }
  for (const [ip, status] of [["2001:db8::1", 429], ["192.0.2.1", 401], ["2001:db8::1, 2001:db8::1", 401]] as const) {
    const response = await fetch(url + "-wrong", { method: "POST", headers: { "cf-connecting-ip": ip } });
    assert.equal(response.status, status);
  }
});

test("MCP ignores forwarded IPs from a non-loopback peer even with tunnel trust enabled", async (t) => {
  const host = Object.values(os.networkInterfaces()).flat().find((ip) => ip?.family === "IPv4" && !ip.internal)?.address;
  if (!host) { t.skip("No non-loopback IPv4 interface"); return; }
  const { url } = await start(t, { host, trustLocalTunnel: true });
  for (let i = 0; i <= 30; i++) {
    const response = await fetch(url + "-wrong", { method: "POST", headers: { "cf-connecting-ip": `192.0.2.${i + 1}` } });
    assert.equal(response.status, i === 30 ? 429 : 401);
  }
});

test("MCP errors omit unexpected exceptions and untrusted method names", async (t) => {
  const { daemon, url } = await start(t);
  const call = async (method: string) => {
    const response = await fetch(url, { method: "POST", body: JSON.stringify({ id: 1, method }) });
    return (await response.json()).error;
  };
  assert.deepEqual(await call("secret-input"), { code: -32601, message: "method not found" });
  daemon.rpc = async () => { throw new Error("private filesystem path"); };
  assert.deepEqual(await call("ping"), { code: -32603, message: "internal error" });
});

test("rotate-token replaces only the MCP credential and prints the public URL", (t) => {
  const dir = tempDir(t);
  const secretFile = path.join(dir, "mcp-token");
  fs.writeFileSync(secretFile, "old-secret\n", { mode: 0o644 });
  fs.writeFileSync(path.join(dir, "ipc-token"), "ipc-secret\n");
  const env = { ...process.env, DOTS_CONFIG_DIR: dir, DOTS_DATA_DIR: dir };
  delete (env as NodeJS.ProcessEnv).DOTS_MCP_TOKEN;
  const run = (origin: string, extra?: NodeJS.ProcessEnv) => spawnSync(
    process.execPath, ["bin/dots-acp.js", "rotate-token", origin],
    { encoding: "utf8", env: { ...env, ...extra } },
  );
  for (const failure of [run("http://example.test"), run("https://example.test", { DOTS_MCP_TOKEN: "override" })]) {
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.equal(fs.readFileSync(secretFile, "utf8"), "old-secret\n");
  }
  const result = run("https://example.test");
  assert.equal(result.status, 0, result.stderr);
  const token = fs.readFileSync(secretFile, "utf8").trim();
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(result.stdout.trim(), "https://example.test/mcp/" + token);
  assert.equal(fs.readFileSync(path.join(dir, "ipc-token"), "utf8"), "ipc-secret\n");
  if (process.platform !== "win32") assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
});
