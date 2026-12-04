import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseToolCalls, runTool, needsPermission, resolveInside } from "../tools.js";

test("parses tool blocks and reports bad JSON", () => {
  const { calls, errors } = parseToolCalls('hola\n```tool\n{"name":"read_file","path":"a"}\n```\n```tool\n{oops}\n```');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.equal(errors.length, 1);
  assert.equal(parseToolCalls("sin herramientas").calls.length, 0);
});

test("permissions: reads are free, writes and commands are not", () => {
  assert.equal(needsPermission({ name: "read_file" }), false);
  assert.equal(needsPermission({ name: "gh", args: ["pr", "list"] }), false);
  assert.equal(needsPermission({ name: "gh", args: ["pr", "create"] }), true);
  assert.equal(needsPermission({ name: "gh", args: ["api", "user"] }), true);
  assert.equal(needsPermission({ name: "run", command: "ls" }), true);
  assert.equal(needsPermission({ name: "write_file" }), true);
});

test("file tools stay inside the project", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-"));
  const sig = new AbortController().signal;
  assert.match(await runTool({ name: "write_file", path: "x/a.txt", content: "uno\ndos" }, dir, sig), /escrito/);
  assert.match(await runTool({ name: "edit_file", path: "x/a.txt", old: "dos", new: "tres" }, dir, sig), /editado/);
  assert.match(await runTool({ name: "read_file", path: "x/a.txt" }, dir, sig), /2\ttres/);
  assert.match(await runTool({ name: "read_file", path: "../../etc/passwd" }, dir, sig), /fuera del proyecto/);
  assert.throws(() => resolveInside(dir, "/etc"));
  fs.rmSync(dir, { recursive: true });
});
