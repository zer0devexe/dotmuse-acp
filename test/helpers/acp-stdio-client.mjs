import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const BIN_PATH = join(REPO_ROOT, "bin", "dots-acp.js");
export const DIST_ENTRY_PATH = join(REPO_ROOT, "dist", "index.js");

/**
 * Validates that a single NDJSON line from stdout is a well-formed JSON-RPC 2.0 message.
 * Returns { ok: true, message } or { ok: false, reason }.
 */
export function parseAndValidateJsonRpcLine(line) {
  if (line.length === 0) {
    return { ok: false, reason: "Empty line written to stdout (blank line between newlines)" };
  }

  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    return {
      ok: false,
      reason: `Non-JSON line written to stdout: ${JSON.stringify(line)} (${err.message})`,
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: `JSON value on stdout is not a JSON-RPC object: ${JSON.stringify(line)}`,
    };
  }

  if (parsed.jsonrpc !== "2.0") {
    return {
      ok: false,
      reason: `Missing or invalid jsonrpc version (expected "2.0"): ${JSON.stringify(line)}`,
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(parsed, "id");
  const hasMethod = Object.prototype.hasOwnProperty.call(parsed, "method");
  const hasResult = Object.prototype.hasOwnProperty.call(parsed, "result");
  const hasError = Object.prototype.hasOwnProperty.call(parsed, "error");

  if (hasId) {
    const idValid =
      parsed.id === null || typeof parsed.id === "string" || typeof parsed.id === "number";
    if (!idValid) {
      return { ok: false, reason: `Invalid JSON-RPC id: ${JSON.stringify(line)}` };
    }
  }

  if (hasMethod) {
    if (typeof parsed.method !== "string" || parsed.method.length === 0) {
      return { ok: false, reason: `Invalid JSON-RPC method: ${JSON.stringify(line)}` };
    }
    if (hasResult || hasError) {
      return {
        ok: false,
        reason: `JSON-RPC request/notification must not contain result/error: ${JSON.stringify(line)}`,
      };
    }
    return { ok: true, message: parsed };
  }

  // Otherwise must be a Response
  if (!hasId) {
    return {
      ok: false,
      reason: `JSON-RPC response missing id and method: ${JSON.stringify(line)}`,
    };
  }

  if (hasResult === hasError) {
    return {
      ok: false,
      reason: `JSON-RPC response must have exactly one of result or error: ${JSON.stringify(line)}`,
    };
  }

  if (hasError) {
    const errObj = parsed.error;
    if (
      !errObj ||
      typeof errObj !== "object" ||
      !Number.isInteger(errObj.code) ||
      typeof errObj.message !== "string"
    ) {
      return {
        ok: false,
        reason: `Malformed JSON-RPC error object: ${JSON.stringify(line)}`,
      };
    }
  }

  return { ok: true, message: parsed };
}

/**
 * Spawns the built dots-acp binary over stdio and provides a raw JSON-RPC 2.0 test client
 * that validates every single byte written to stdout.
 */
export function spawnAcpAgent(options = {}) {
  if (!fs.existsSync(DIST_ENTRY_PATH)) {
    throw new Error(
      `Built entrypoint not found at ${DIST_ENTRY_PATH}. Run "npm run build" before running tests.`,
    );
  }

  const fakeDefaults = options.fake === false
    ? {}
    : {
        DOTS_ACP_FAKE: "1",
        DOTS_DATA_DIR: join(tmpdir(), "dots-acp-test-data"),
        DOTS_LOG_FILE: "0",
      };

  const env = {
    ...process.env,
    ...fakeDefaults,
    ...(options.env ?? {}),
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }

  const child = spawn(process.execPath, [options.binPath ?? BIN_PATH], {
    cwd: options.cwd ?? REPO_ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const decoder = new StringDecoder("utf8");
  let stdoutBuffer = "";
  let stderrText = "";
  let nextId = 1;

  const rawStdoutLines = [];
  const stdoutViolations = [];
  const messages = [];
  const notifications = [];
  const pendingRequests = new Map();
  const messageWaiters = new Set();

  let exitInfo = null;
  let exitResolve;
  const exitPromise = new Promise((resolve) => {
    exitResolve = resolve;
  });

  function formatDiagnostics() {
    const parts = [];
    if (stdoutViolations.length > 0) {
      parts.push(`stdout violations:\n  - ${stdoutViolations.join("\n  - ")}`);
    }
    if (stderrText.trim().length > 0) {
      parts.push(`stderr:\n${stderrText.trim()}`);
    }
    return parts.length > 0 ? `\n${parts.join("\n")}` : "";
  }

  function handleLine(rawLine) {
    // Strip a single trailing \r if CRLF was used, without hiding other whitespace
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    rawStdoutLines.push(line);

    const check = parseAndValidateJsonRpcLine(line);
    if (!check.ok) {
      stdoutViolations.push(check.reason);
      return;
    }

    const msg = check.message;
    messages.push(msg);

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const hasMethod = Object.prototype.hasOwnProperty.call(msg, "method");

    if (hasId && !hasMethod) {
      const pending = pendingRequests.get(msg.id);
      if (pending) {
        pendingRequests.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      } else {
        stdoutViolations.push(`Received unexpected JSON-RPC response for unknown id ${JSON.stringify(msg.id)}`);
      }
      return;
    }

    if (!hasId && hasMethod) {
      notifications.push(msg);
    }
    options.onMessage?.(msg);
    for (const waiter of messageWaiters) {
      if (waiter.predicate(msg)) {
        messageWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
    }
  }

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += decoder.write(chunk);
    let nlIndex;
    while ((nlIndex = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, nlIndex);
      stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
      handleLine(line);
    }
  });

  child.stdout.on("end", () => {
    stdoutBuffer += decoder.end();
    if (stdoutBuffer.length > 0) {
      stdoutViolations.push(
        `Unterminated trailing bytes on stdout (missing newline): ${JSON.stringify(stdoutBuffer)}`,
      );
      stdoutBuffer = "";
    }
  });

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    stderrText += text;
    options.onStderr?.(text);
  });

  child.on("exit", (code, signal) => {
    exitInfo = { code, signal };
    exitResolve(exitInfo);

    for (const [id, pending] of pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(
        new Error(
          `Agent exited (code=${code}, signal=${signal}) while awaiting response for id=${id} (${pending.method}).${formatDiagnostics()}`,
        ),
      );
    }
    pendingRequests.clear();

    for (const waiter of messageWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(
          `Agent exited (code=${code}, signal=${signal}) while awaiting a message.${formatDiagnostics()}`,
        ),
      );
    }
    messageWaiters.clear();
  });

  function writeJsonRpc(payload) {
    assert.equal(child.exitCode, null, `Cannot send message; agent already exited.${formatDiagnostics()}`);
    child.stdin.write(JSON.stringify(payload) + (options.lineEnding ?? "\n"));
  }

  /**
   * Sends a JSON-RPC request and returns the raw response object ({ jsonrpc, id, result | error }).
   */
  function request(method, params, { timeoutMs = 5000 } = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for response to ${method} (id=${id}).${formatDiagnostics()}`,
          ),
        );
      }, timeoutMs);

      pendingRequests.set(id, { method, resolve, reject, timer });
      writeJsonRpc({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * Sends a JSON-RPC request, asserts there is no JSON-RPC error, and returns `result`.
   */
  async function call(method, params, opts) {
    const res = await request(method, params, opts);
    assert.equal(
      res.error,
      undefined,
      `Expected successful response for ${method}, got JSON-RPC error: ${JSON.stringify(res.error)}${formatDiagnostics()}`,
    );
    return res.result;
  }

  /**
   * Sends a JSON-RPC notification (no id).
   */
  function notify(method, params) {
    writeJsonRpc({ jsonrpc: "2.0", method, params });
  }

  function waitForMessage(source, predicate, timeoutMs, fromIndex) {
    for (let i = fromIndex; i < source.length; i++) {
      if (predicate(source[i])) {
        return Promise.resolve(source[i]);
      }
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          messageWaiters.delete(waiter);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for a matching message.${formatDiagnostics()}`,
            ),
          );
        }, timeoutMs),
      };
      messageWaiters.add(waiter);
    });
  }

  function waitForNotification(predicate, { timeoutMs = 2000, fromIndex = notifications.length } = {}) {
    return waitForMessage(notifications, (msg) => !Object.hasOwn(msg, "id") && predicate(msg), timeoutMs, fromIndex);
  }

  function waitForRequest(method, { timeoutMs = 2000, fromIndex = messages.length } = {}) {
    return waitForMessage(messages, (msg) => Object.hasOwn(msg, "id") && msg.method === method, timeoutMs, fromIndex);
  }

  function respond(id, result) {
    writeJsonRpc({ jsonrpc: "2.0", id, result });
  }

  function respondError(id, error) {
    writeJsonRpc({ jsonrpc: "2.0", id, error });
  }

  function assertStdoutPure() {
    assert.deepEqual(
      stdoutViolations,
      [],
      `stdout contained non-JSON-RPC output:\n${stdoutViolations.join("\n")}${formatDiagnostics()}`,
    );
  }

  async function close({ timeoutMs = 5000 } = {}) {
    if (exitInfo) return exitInfo;

    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }

    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const outcome = await Promise.race([exitPromise, timeout]);
    clearTimeout(timeoutId);

    if (outcome && outcome.timedOut) {
      child.kill();
      let killTimeoutId;
      const killTimeout = new Promise((resolve) => {
        killTimeoutId = setTimeout(() => resolve(null), 1500);
      });
      const afterSigterm = await Promise.race([exitPromise, killTimeout]);
      clearTimeout(killTimeoutId);
      if (!afterSigterm) {
        child.kill("SIGKILL");
        await exitPromise;
      }
      throw new Error(
        `Agent did not exit cleanly within ${timeoutMs}ms after closing stdin.${formatDiagnostics()}`,
      );
    }

    // Give stdout "end" event a tick to flush any trailing bytes check
    await new Promise((resolve) => setImmediate(resolve));
    return exitInfo;
  }

  return {
    child,
    request,
    call,
    notify,
    respond,
    respondError,
    waitForNotification,
    waitForRequest,
    assertStdoutPure,
    close,
    messages,
    notifications,
    rawStdoutLines,
    stdoutViolations,
    get stderr() {
      return stderrText;
    },
  };
}
