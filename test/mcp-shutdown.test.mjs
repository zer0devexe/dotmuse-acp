import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Daemon } from "../dist/mcp/daemon.js";

function processStopped(pid) {
  try { return /\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

for (const state of ["active", "cancelled", "unresponsive"]) {
  test(`daemon close kills descendants when a call is ${state}`, {
    skip: process.platform !== "linux" && "Requires Linux /proc process states",
    timeout: 8000,
  }, async (t) => {
    const cwd = fs.mkdtempSync(join(tmpdir(), "dots-mcp-shutdown-"));
    const daemon = new Daemon({ token: "public-test-token", ipcToken: "local-test-token", stateDir: cwd, mcpPort: 0, ipcPort: 0 });
    const workerPidFile = join(cwd, "worker.pid");
    t.after(async () => {
      await daemon.close();
      if (fs.existsSync(workerPidFile)) {
        const pid = Number(fs.readFileSync(workerPidFile, "utf8"));
        if (pid > 0 && !processStopped(pid)) process.kill(pid, "SIGKILL");
      }
      fs.rmSync(cwd, { force: true, recursive: true });
    });
    fs.writeFileSync(join(cwd, "leader.cjs"), `
      ${state === "unresponsive" ? 'process.on("SIGTERM", () => {});' : ""}
      require("node:child_process").spawn(process.execPath, ["worker.cjs"], { stdio: "ignore" });
    `);
    fs.writeFileSync(join(cwd, "worker.cjs"), `
      process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync("worker.pid", String(process.pid));
      setInterval(() => {}, 1000);
    `);

    // Exercise the real tool and shutdown code without opening a listening socket.
    const sessionId = "shutdown";
    const { registrationId, toolToken } = daemon.tools.register(sessionId, cwd);
    const registration = { sessionId, registrationId };
    const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
    const call = daemon.rpc("tools/call", { name: "run", arguments: { toolToken, command: `exec ${node} leader.cjs` } });
    const pending = await daemon.tools.poll(registration, 0, AbortSignal.timeout(1000));
    assert.equal(daemon.tools.decide(registration, pending.events[0].toolCallId, true), true);

    const readyBy = Date.now() + 2000;
    let workerPid = 0;
    while (!workerPid) {
      assert.ok(Date.now() < readyBy, "worker did not start");
      if (fs.existsSync(workerPidFile)) workerPid = Number(fs.readFileSync(workerPidFile, "utf8"));
      if (!workerPid) await delay(10);
    }
    if (state === "cancelled") {
      daemon.tools.unregister(registration, pending.cursor);
      assert.equal((await call).isError, true);
      assert.equal(processStopped(workerPid), false, "worker should survive SIGTERM");
    }

    await daemon.close();
    assert.equal((await call).isError, true);
    // Give the kernel a moment to deliver SIGKILL and reap the child.
    const stoppedBy = Date.now() + 1000;
    while (!processStopped(workerPid) && Date.now() < stoppedBy) await delay(10);
    assert.equal(processStopped(workerPid), true, "daemon closed while the worker was still alive");
    assert.ok("error" in daemon.tools.register(sessionId, cwd));
  });
}
