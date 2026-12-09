import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeEqual, escapeRegExp, ensurePrivateDir, writePrivateFile, chmodQuiet, preview } from "../secure.js";
import { selectorsFor } from "../selectors.js";
import { ownBrowserWsUrl } from "../browser.js";

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("", ""), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual(undefined, "x"), false);
  assert.equal(safeEqual("x", null), false);
  assert.equal(safeEqual(123, 123), false);
});

test("preview truncates sensitive text at boundary unless DOTS_DEBUG=1", () => {
  assert.equal(preview("short", 10), '"short"');
  assert.equal(preview("exact10chr", 10), '"exact10chr"');
  assert.equal(preview("0123456789abcdef", 10), '"0123456789"… (+6)');
  assert.equal(preview("a".repeat(40)), JSON.stringify("a".repeat(40)));
  assert.equal(preview("a".repeat(45)), `${JSON.stringify("a".repeat(40))}… (+5)`);
});

test("chmodQuiet ignores nonexistent paths without throwing", () => {
  assert.doesNotThrow(() => chmodQuiet(path.join(os.tmpdir(), "dots-nonexistent-" + Date.now()), 0o600));
});

test("escapeRegExp and selector quoting", () => {
  const name = 'F.R.I.D.A.Y (x) "q" \\';
  assert.ok(new RegExp(`^${escapeRegExp(name)}$`).test(name));
  assert.ok(!new RegExp(`^${escapeRegExp("F.R")}$`).test("FxR"));
  assert.match(selectorsFor("chatgpt").sidebarEntry(name), /:has-text\("F\.R\.I\.D\.A\.Y \(x\) \\"q\\" \\\\"\)/);
});

test("private files and dirs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dots-sec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "p");
  ensurePrivateDir(dir);
  assert.ok(fs.statSync(dir).isDirectory());
  if (process.platform !== "win32") assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const f = path.join(dir, "f");
  fs.writeFileSync(f, "x", { mode: 0o644 });
  writePrivateFile(f, "y");
  assert.equal(fs.readFileSync(f, "utf8"), "y");
  if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("ownBrowserWsUrl reads the owner's private CDP file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-cdp-"));
  assert.throws(() => ownBrowserWsUrl(dir, 9333), /dotmuse-cdp\.json/);
  fs.writeFileSync(path.join(dir, "dotmuse-cdp.json"), JSON.stringify({ port: 9333, ws: "ws://127.0.0.1:9333/devtools/browser/abc-123" }));
  assert.equal(ownBrowserWsUrl(dir, 9333), "ws://127.0.0.1:9333/devtools/browser/abc-123");
  assert.throws(() => ownBrowserWsUrl(dir, 9334), /no escucha/);
  fs.writeFileSync(path.join(dir, "dotmuse-cdp.json"), JSON.stringify({ port: 9333, ws: "ws://evil.example:9333/devtools/browser/x" }));
  assert.throws(() => ownBrowserWsUrl(dir, 9333), /no escucha/);
});
