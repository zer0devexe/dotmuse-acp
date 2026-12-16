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
  // Let the SIGINT handler run first: two back-to-back signals can be delivered in either order.
  await new Promise((r) => setTimeout(r, 200));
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
    { DOTS_LOG_FILE: file, DOTS_LOG_FORMAT: undefined },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "[dots-acp] hola 42 { k: 1 }\n[dots-acp] segunda línea\n");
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

test("log redacts credentials, conversations and home paths in both sinks and formats", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-redaction-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "log");
  const home = path.join(dir, "private-home");
  const input = [
    "env mcp-secret-xxx ipc-secret-xxx",
    "https://mcp.example/mcp/private-url-token",
    "/mcp/private-local-token-with-more-characters",
    "source src/mcp/daemon.ts:559",
    'data {"toolToken":"private-tool-token","ipcToken":"private-ipc-token","mcpToken":"private-mcp-token"}',
    "Bearer private-bearer",
    "Authorization: Basic private-auth",
    "Cookie: a=private-cookie; b=another-cookie",
    'headers {"Authorization":"Basic json-auth","Cookie":"a=json-cookie; b=another"}',
    "https://chatgpt.com/g/workspace/c/conversation-secret?foo=private-query,still-private#private-hash",
    "https://muse.ai/?chat=thread-1234&foo=query-private",
    "https://muse.ai/#/thread/abcdefghijk?foo=hash-private",
    "https://custom.example/custom-route-id",
    `perfil ${home}/profile`,
  ].join("\n");
  for (const logFormat of [undefined, "json"]) {
    const result = runNode(
      `import { log, flushLog } from ${JSON.stringify(logPath)};
       log(${JSON.stringify(input)});
       await flushLog();`,
      {
        HOME: home, USERPROFILE: home, DOTS_LOG_FILE: file, DOTS_LOG_FORMAT: logFormat, DOTS_DEBUG: "1",
        DOTS_MCP_TOKEN: "mcp-secret-xxx", DOTS_IPC_TOKEN: "ipc-secret-xxx", DOTS_URL: "https://custom.example/",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    const saved = fs.readFileSync(file, "utf8");
    for (const output of [result.stderr, saved]) {
      const message = logFormat === "json" ? JSON.parse(output).message : output;
      assert.doesNotMatch(message, /private|secret-xxx|json-auth|json-cookie|another|workspac/);
      assert.match(message, /chatgpt\.com\/conversa…/);
      assert.match(message, /muse\.ai\/thread-1…/);
      assert.match(message, /muse\.ai\/abcdefgh…/);
      assert.match(message, /custom\.example\/custom-r…/);
      assert.match(message, /perfil ~\/profile/);
      assert.match(message, /src\/mcp\/daemon\.ts:559/);
    }
    if (logFormat === "json") {
      assert.equal(saved, result.stderr);
      assert.equal(saved.trimEnd().split("\n").length, 1);
      const { timestamp, pid } = JSON.parse(saved);
      assert.equal(new Date(timestamp).toISOString(), timestamp);
      assert.ok(Number.isInteger(pid) && pid > 0);
    }
    fs.unlinkSync(file);
  }
});

test("prompt contents appear only in debug logs after redaction", () => {
  const prompt = "Bearer hidden-credential " + "a".repeat(90) + " prompt-end";
  for (const debug of ["0", "1"]) {
    const result = runNode(
      `import { logPrompt } from ${JSON.stringify(logPath)};
       logPrompt("prompt", ${JSON.stringify(prompt)});`,
      { DOTS_LOG_FILE: "0", DOTS_LOG_FORMAT: undefined, DOTS_DEBUG: debug },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /hidden-credential/);
    if (debug === "1") {
      assert.match(result.stderr, /prompt-end/);
      assert.match(result.stderr, /Bearer <redacted>/);
    }
    else {
      assert.doesNotMatch(result.stderr, /prompt-end/);
      assert.doesNotMatch(result.stderr, /Bearer/);
    }
  }
});
