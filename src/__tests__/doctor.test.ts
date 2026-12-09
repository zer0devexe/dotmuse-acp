import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { diagnose } from "../doctor.js";
import { Daemon } from "../mcp/daemon.js";

function fixture(t: { after: (cleanup: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "dots-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const secret = "local-secret-for-tests-1234567";
const ws = (port: number) => `ws://127.0.0.1:${port}/devtools/browser/test`;

test("doctor checks both profiles, custom locations and an IPC health response", async (t) => {
  const dir = fixture(t);
  const configDir = join(dir, "config");
  const muse = join(dir, "custom-muse");
  for (const profile of [join(dir, "profile"), muse]) {
    const cookies = join(profile, "Default", "Network");
    mkdirSync(cookies, { recursive: true });
    writeFileSync(join(cookies, "Cookies"), "");
  }
  mkdirSync(configDir);
  writeFileSync(join(configDir, "mcp-token"), secret, { mode: 0o600 });
  writeFileSync(join(configDir, "subscriptions.json"), JSON.stringify([{ expiresAt: null }, { expiresAt: 101 }]));

  const checks = await diagnose({
    configDir, dataDir: dir, logFile: "0", nodeVersion: "22.13.0",
    backend: "meta", profileOverride: muse, cdpPortOverride: "9876",
    ipcPort: 9877, executable() {}, now: () => 100,
    browserWs(profile, port) {
      assert.equal(port, profile === muse ? 9876 : 9333);
      return ws(port);
    },
    fetch: async (url, init) => {
      const endpoint = new URL(String(url));
      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.equal(init?.redirect, "error");
      if (endpoint.pathname === "/health") {
        assert.equal(endpoint.port, "9877");
        assert.equal(init?.headers, undefined);
        return Response.json({ ok: true });
      }
      return Response.json({ webSocketDebuggerUrl: ws(Number(endpoint.port)) });
    },
  });
  assert.equal(checks.length, 10);
  assert.ok(checks.every((result) => result.status === "OK"), JSON.stringify(checks));
  assert.ok(!JSON.stringify(checks).includes(secret));
});

test("doctor sends no IPC credentials or session data to an unknown listener", async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "ipc-token"), secret, { mode: 0o600 });
  const requests: unknown[] = [];
  const rawHeaders: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    rawHeaders.push(...req.rawHeaders);
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      cookie: req.headers.cookie,
      body: Buffer.concat(chunks).toString(),
    });
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const checks = await diagnose({
      configDir: dir, dataDir: dir, logFile: "0", ipcPort: address.port,
      executable() {}, browserWs: () => "",
    });
    assert.equal(checks.find((result) => result.id === "ipc")?.status, "FALLO");
    assert.deepEqual(requests, [{
      method: "GET", url: "/health", authorization: undefined, cookie: undefined, body: "",
    }]);
    assert.ok(!JSON.stringify(rawHeaders).includes(secret));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("doctor reports independent failures and leaves expired subscriptions and file modes intact", async (t) => {
  const dir = fixture(t);
  const tokenFile = join(dir, "mcp-token");
  const subsFile = join(dir, "subscriptions.json");
  const subscription = JSON.stringify([{ id: "expired", name: "t3.prompt", expiresAt: 100 }]);
  writeFileSync(tokenFile, secret, { mode: 0o644 });
  writeFileSync(subsFile, subscription);
  const mode = statSync(tokenFile).mode;

  const daemon = new Daemon({ token: secret, ipcToken: secret, stateDir: dir, mcpPort: 0, ipcPort: 0 });
  const { ipcPort } = await daemon.start();
  try {
    const checks = await diagnose({
      dataDir: dir, configDir: dir, logFile: dir, nodeVersion: "23.1.0", platform: "linux",
      backend: "chatgpt", profileOverride: undefined, cdpPortOverride: undefined,
      ipcPort, executable() { throw new Error(secret); }, now: () => 100,
    });
    assert.equal(checks.find((result) => result.id === "ipc")?.status, "OK");
    assert.equal((await fetch(`http://127.0.0.1:${ipcPort}/status`)).status, 401);
    assert.ok(checks.filter((result) => result.id !== "ipc").every((result) => result.status === "FALLO" && result.advice));
    assert.ok(!JSON.stringify(checks).includes(secret));
    assert.equal(readFileSync(subsFile, "utf8"), subscription);
    assert.equal(statSync(tokenFile).mode, mode);
  } finally {
    await daemon.close();
  }
});

test("doctor CLI keeps JSON on stdout and leaves an empty state directory untouched", (t) => {
  const dir = fixture(t);
  const env = {
    ...process.env,
    DOTS_DATA_DIR: dir,
    DOTS_CONFIG_DIR: dir,
    DOTS_LOG_FILE: join(dir, "log"),
    DOTS_IPC_TOKEN: "",
  };
  const entry = new URL("../../bin/dots-acp.js", import.meta.url);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [fileURLToPath(entry), "doctor", ...args], { env, encoding: "utf8" });
  const result = run("--json");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.checks.length, 10);
  assert.match(run().stdout, /^FALLO /m);
  assert.equal(run("--typo").status, 2);
  assert.deepEqual(readdirSync(dir), []);
});
