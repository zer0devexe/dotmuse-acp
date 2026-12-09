import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileLogger } from "../log.js";

test("rotates by UTF-8 bytes and retains one private backup across writers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "dots-acp.log");
  const write = createFileLogger(file, 8);
  const otherWrite = createFileLogger(file, 8);
  await write("ááá\n");
  await Promise.all([write("ééé\n"), otherWrite("ííí\n")]);
  const active = fs.readFileSync(file, "utf8");
  const previous = fs.readFileSync(`${file}.1`, "utf8");
  assert.deepEqual([active, previous].sort(), ["ééé\n", "ííí\n"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["dots-acp.log", "dots-acp.log.1"]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(`${file}.1`).mode & 0o777, 0o600);
  }
  await write("é".repeat(12) + "\n");
  assert.equal(fs.readFileSync(file, "utf8"), "éé…\n");
});
