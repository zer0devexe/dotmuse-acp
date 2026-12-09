import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const distDir = fileURLToPath(new URL("..", import.meta.url));
const indexPath = path.join(distDir, "index.js");
const logPath = path.join(distDir, "log.js");
const pathsPath = path.join(distDir, "paths.js");
const securePath = path.join(distDir, "secure.js");

function runNode(script: string, env: Record<string, string | undefined>) {
  const cleanEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete cleanEnv[k];
    else cleanEnv[k] = v;
  }
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: cleanEnv,
    timeout: 5000,
  });
}

test("CLI prints usage and exits 0 for --help, -h and help", () => {
  for (const flag of ["--help", "-h", "help"]) {
    const res = spawnSync(process.execPath, [indexPath, flag], { encoding: "utf8", timeout: 5000 });
    assert.equal(res.status, 0, flag);
    assert.match(res.stdout, /Uso: dots-acp \[comando\]/);
    assert.match(res.stdout, /DOTS_BACKEND/);
  }
});

test("CLI serve starts with ephemeral ports, logs bound ports, and exits 143 on SIGTERM", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cli-serve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DOTS_DATA_DIR: dir,
    DOTS_CONFIG_DIR: dir,
    DOTS_LOG_FILE: "0",
    DOTS_MCP_PORT: "0",
    DOTS_IPC_PORT: "0",
  };
  delete env.DOTS_MCP_TOKEN;
  delete env.DOTS_IPC_TOKEN;
  const child = spawn(process.execPath, [indexPath, "serve"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start: ${stderr}`)), 5000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.includes("IPC local en http://127.0.0.1:")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early with ${code}: ${stderr}`));
    });
  });

  await ready;
  const mcpMatch = /MCP escuchando en http:\/\/127\.0\.0\.1:(\d+)\/mcp\/<token>/.exec(stderr);
  const ipcMatch = /IPC local en http:\/\/127\.0\.0\.1:(\d+);/.exec(stderr);
  assert.ok(mcpMatch && Number(mcpMatch[1]) > 0, `expected bound MCP port > 0 in stderr:\n${stderr}`);
  assert.ok(ipcMatch && Number(ipcMatch[1]) > 0, `expected bound IPC port > 0 in stderr:\n${stderr}`);

  // Verify the IPC /status endpoint actually responds using the created ipc-token.
  const ipcToken = fs.readFileSync(path.join(dir, "ipc-token"), "utf8").trim();
  const statusRes = await fetch(`http://127.0.0.1:${ipcMatch[1]}/status`, {
    headers: { authorization: `Bearer ${ipcToken}` },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), { subscriptions: 0 });

  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.kill("SIGTERM");
  assert.equal(await exited, 143);
});

test("CLI ACP agent exits 130 on SIGINT and ignores duplicate signals", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cli-sigint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [indexPath], {
    env: { ...process.env, DOTS_DATA_DIR: dir, DOTS_CONFIG_DIR: dir, DOTS_LOG_FILE: "0", DOTS_ACP_FAKE_AGENT: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Wait for the agent to finish booting by sending initialize and receiving its response.
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("agent did not answer initialize")), 5000);
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\n")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`agent exited early with ${code}`));
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n");
  await ready;

  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.kill("SIGINT");
  child.kill("SIGTERM"); // second signal after abort must not overwrite exitCode 130
  assert.equal(await exited, 130);
});

test("CLI reports fatal startup error and exits 1 when DOTS_MCP_TOKEN is invalid", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cli-fatal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [indexPath, "serve"], {
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      DOTS_DATA_DIR: dir,
      DOTS_CONFIG_DIR: dir,
      DOTS_LOG_FILE: "0",
      DOTS_MCP_TOKEN: "too-short",
    },
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /error fatal:.*24 caracteres/);
});

test("log writes owner-only log file and swallows filesystem write errors", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-log-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "nested", "dots-acp.log");
  const ok = runNode(
    `import { log } from ${JSON.stringify(logPath)};
     log("hola", 42, { k: 1 });
     log("segunda línea");`,
    { DOTS_LOG_FILE: file },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /\[dots-acp\] hola 42/);
  const content = fs.readFileSync(file, "utf8");
  const lines = content.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T.*\[\d+\] hola 42 \[object Object\]$/);
  assert.match(lines[1], /segunda línea$/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  // Pointing DOTS_LOG_FILE at an existing directory must not throw.
  const unwritable = runNode(
    `import { log } from ${JSON.stringify(logPath)};
     log("no crash");`,
    { DOTS_LOG_FILE: dir },
  );
  assert.equal(unwritable.status, 0, unwritable.stderr);
  assert.match(unwritable.stderr, /\[dots-acp\] no crash/);
});

test("paths derives defaults from HOME when DOTS_*_DIR env vars are unset", (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "dots-home-"));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const res = runNode(
    `import { DATA_DIR, CONFIG_DIR, LOG_FILE } from ${JSON.stringify(pathsPath)};
     console.log(JSON.stringify({ DATA_DIR, CONFIG_DIR, LOG_FILE }));`,
    {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
      DOTS_DATA_DIR: undefined,
      DOTS_CONFIG_DIR: undefined,
      DOTS_LOG_FILE: undefined,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  const expectedDir = process.platform === "win32"
    ? path.join(fakeHome, "AppData", "Local", "dots-acp")
    : path.join(fakeHome, ".config", "dots-acp");
  assert.equal(parsed.DATA_DIR, expectedDir);
  assert.equal(parsed.CONFIG_DIR, expectedDir);
  assert.equal(parsed.LOG_FILE, path.join(expectedDir, "dots-acp.log"));
});

test("secure preview returns full text when DOTS_DEBUG=1", () => {
  const long = "secret-".repeat(20);
  const res = runNode(
    `import { DEBUG, preview } from ${JSON.stringify(securePath)};
     console.log(JSON.stringify({ DEBUG, out: preview(${JSON.stringify(long)}, 10) }));`,
    { DOTS_DEBUG: "1" },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.DEBUG, true);
  assert.equal(parsed.out, JSON.stringify(long));
});
