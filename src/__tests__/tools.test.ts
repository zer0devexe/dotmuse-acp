import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseToolCalls, toolProseStream, runTool, needsPermission, resolveInside, SENSITIVE_GLOBS, toolTitle, formatResults, TOOL_PROCESS_GRACE_MS } from "../tools.js";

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

test("file tools stay inside the project with a symlinked cwd", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const project = path.join(temp, "project");
  const dir = path.join(temp, "alias");
  fs.mkdirSync(project);
  fs.symlinkSync(project, dir, "junction");

  const sig = new AbortController().signal;
  assert.equal(
    await runTool({ name: "write_file", path: "x/a.txt", content: "uno\ndos" }, dir, sig),
    `escrito ${path.join("x", "a.txt")} (7 caracteres)`,
  );
  assert.match(await runTool({ name: "edit_file", path: "x/a.txt", old: "dos", new: "tres" }, dir, sig), /editado/);
  assert.match(await runTool({ name: "read_file", path: "x/a.txt" }, dir, sig), /2\ttres/);
  assert.match(await runTool({ name: "read_file", path: "../../etc/passwd" }, dir, sig), /fuera del proyecto/);
  assert.throws(() => resolveInside(dir, "/etc"));
});

test("review fixes: exact tag, gh allowlist, secrets, symlinks", async () => {
  assert.equal(parseToolCalls('````md\n  ```tool\n{"name":"run","command":"x"}\n  ```\n````').calls.length, 0);
  assert.equal(parseToolCalls('```toolish\n{"name":"run"}\n```').calls.length, 0);
  assert.equal(needsPermission({ name: "gh", args: ["co", "list"] }), true);
  assert.equal(needsPermission({ name: "gh", args: ["pr", "view", "--web"] }), true);
  assert.equal(needsPermission({ name: "read_file", path: ".env" }), true);
  assert.equal(needsPermission({ name: "read_file", path: "config/.env.local" }), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-"));
  fs.symlinkSync(path.join(os.tmpdir(), "dots-outside-" + Date.now()), path.join(dir, "link"));
  assert.match(await runTool({ name: "write_file", path: "link", content: "x" }, dir, new AbortController().signal), /enlace simbólico/);
  fs.rmSync(dir, { recursive: true });
});

test("parses blocks whose fences the web page stripped", () => {
  const { calls } = parseToolCalls('tool\n{"name": "list_dir", "path": "."}\n\ntool\n{"name": "gh", "args": ["auth", "status"]}');
  assert.deepEqual(calls.map((c) => c.name), ["list_dir", "gh"]);
  assert.equal(parseToolCalls("uso la tool\nde lectura").calls.length, 0);
});

test("security review: secrets and gh token", async () => {
  assert.equal(needsPermission({ name: "read_file", path: ".env/" }), true);
  assert.equal(needsPermission({ name: "read_file", path: ".env/." }), true);
  assert.equal(needsPermission({ name: "search", pattern: ".", path: ".env" }), true);
  assert.equal(needsPermission({ name: "gh", args: ["auth", "status", "--show-token"] }), true);
  assert.equal(needsPermission({ name: "gh", args: ["auth", "status"] }), true);
  assert.equal(needsPermission({ name: "gh", args: ["pr", "checks", "--watch"] }), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-"));
  fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
  fs.symlinkSync(path.join(dir, ".env"), path.join(dir, "notas.txt"));
  assert.match(await runTool({ name: "read_file", path: "notas.txt" }, dir, new AbortController().signal), /sensible/);
  fs.rmSync(dir, { recursive: true });
});

test("a mangled tool call is reported instead of ending the turn", () => {
  const r = parseToolCalls('Image not found\n\n## Churn\n| a | b |\n"name": "write_file", "path": "docs/eda.md"');
  assert.equal(r.calls.length, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(parseToolCalls("He terminado: el repo está listo.").errors.length, 0);
});

test("escaped newlines left in prose count as a mangled call", () => {
  assert.equal(parseToolCalls('Image not found\\n\\n## Churn por antigüedad\\n\\n| a |').errors.length, 1);
});

test("delegate asks permission (kind other); delegate_status does not; instructions explain it only when available", async () => {
  const { toolInstructions, toolKind } = await import("../tools.js");
  assert.equal(needsPermission({ name: "delegate", assistant: "jarvis", task: "x" }), true);
  assert.equal(toolKind({ name: "delegate" }), "other");
  assert.equal(needsPermission({ name: "delegate_status", id: "d1" }), false);
  const team = { self: "F.R.I.D.A.Y", maxActive: 2, members: [
    { id: "friday", name: "F.R.I.D.A.Y", site: "ChatGPT" }, { id: "jarvis", name: "J.A.R.V.I.S", site: "Meta" }] };
  const plain = toolInstructions("/p");
  assert.ok(!plain.includes("delegate"));
  const lead = toolInstructions("/p", team);
  assert.match(lead, /- delegate \{"assistant", "task", "wait"\?\}/);
  assert.match(lead, /"jarvis" \(J\.A\.R\.V\.I\.S, Meta\)/);
  assert.match(lead, /"friday" \(F\.R\.I\.D\.A\.Y, ChatGPT, tú en otra conversación\)/);
  assert.match(lead, /Máximo 2 encargos a la vez/);
  assert.match(toolInstructions("/p", "delegated"), /no puedes usar delegate/);
  // Spread work with the teammate and never end the turn with tasks left queued.
  assert.match(lead, /No termines el turno con encargos "en cola"/);
  assert.match(lead, /recoge el resultado con delegate_status \{"id", "wait": true\}/);
  // The Dot has one conversation: it is not offered as a target for itself.
  const dot = toolInstructions("/p", { ...team, selfShared: true });
  assert.ok(!dot.includes('"friday" (F.R.I.D.A.Y'));
  assert.match(dot, /puedes encargar una subtarea a "jarvis" \(J\.A\.R\.V\.I\.S, Meta\)/);
  assert.match(dot, /No te delegues a ti mismo: tienes una sola conversación web/);
  assert.equal(parseToolCalls('```tool\n{"name":"delegate","assistant":"jarvis","task":"revisa"}\n```').calls[0].assistant, "jarvis");
});

test("the tail of a mangled write_file counts as a broken call", () => {
  assert.equal(parseToolCalls('\\n"}').errors.length, 1);
});

test("toolInstructions documents chunked writes and JSON escaping for long or Markdown files", async () => {
  const { toolInstructions } = await import("../tools.js");
  const prompt = toolInstructions("/p");
  assert.match(prompt, /40 líneas/);
  assert.match(prompt, /write_file.*edit_file/);
  assert.match(prompt, /JSON-escapado/);
  assert.match(prompt, /```tool/);
});

test("ignores tool examples within longer backtick and tilde fences", () => {
  const example = '```tool\n{"name":"read_file","path":"example"}\n```';
  for (const fence of ["````", "~~~"]) {
    assert.deepEqual(parseToolCalls(`${fence}markdown\n${example}\n${fence}`), { calls: [], errors: [] });
  }
  assert.deepEqual(parseToolCalls('```toolish\n{}\n```\ntool\n{"name":"read_file"}').calls, [{ name: "read_file" }]);
});

test("supports longer tool fences and enforces the limit inside JSON arrays", () => {
  const calls = Array.from({ length: 10 }, (_, i) => ({ name: "read_file", path: String(i) }));
  for (const input of [
    `  \`\`\`\`tool\r\n${JSON.stringify(calls)}\r\n  \`\`\`\`\r\n`,
    `tool\n${JSON.stringify(calls)}`,
  ]) {
    const parsed = parseToolCalls(input);
    assert.deepEqual(parsed.calls, calls.slice(0, 8));
    assert.match(parsed.errors[0], /máximo 8/);
  }
  assert.deepEqual(parseToolCalls('```tool\n{"name":"read_file"}'), { calls: [], errors: ["bloque tool sin cierre"] });
});

test("SENSITIVE_GLOBS covers every sensitive name", () => {
  const glob = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
  for (const name of [".env", ".env.local", ".npmrc", ".netrc", ".pypirc", "id_rsa", "a.pem", "a.key", "a.p12", "a.pfx", "credentials.json", "credentials", "secret", "secrets.yml"]) {
    assert.equal(needsPermission({ name: "read_file", path: name }), true, name);
    assert.ok(SENSITIVE_GLOBS.some((g) => glob(g).test(name)), name);
  }
});

test("gh read-only rejects flag spellings that open a browser or stream", () => {
  for (const extra of [["--web=true"], ["--watch=true"], ["-wR", "o/r"], ["-w"], ["--show-token"], ["-it"], ["--interactive=1"]]) {
    assert.equal(needsPermission({ name: "gh", args: ["pr", "view", ...extra] }), true, extra.join(" "));
  }
  assert.equal(needsPermission({ name: "gh", args: ["pr", "view", "-R", "o/r", "--json", "title"] }), false);
});

test("read_file ignores invalid offset/limit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-read-"));
  const sig = new AbortController().signal;
  fs.writeFileSync(path.join(dir, "f.txt"), "a\nb\nc");
  for (const [offset, limit] of [[-5, -1], ["x", "y"], [0, 0], [1.5, 2.5], [Infinity, NaN]]) {
    const out = await runTool({ name: "read_file", path: "f.txt", offset, limit }, dir, sig);
    assert.match(out, /^1\ta\n2\tb\n3\tc$/, `${offset}/${limit}`);
  }
  assert.equal(await runTool({ name: "read_file", path: "f.txt", offset: 2, limit: 1 }, dir, sig), "2\tb\n… [3 líneas en total; usa offset para seguir]");
  fs.rmSync(dir, { recursive: true });
});

test("grep fallback hides sensitive files", { skip: process.platform === "win32" }, async (t) => {
  const grep = ["/usr/bin/grep", "/bin/grep"].find((p) => fs.existsSync(p));
  if (!grep) return t.skip("grep not found");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-grep-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "dots-bin-"));
  fs.symlinkSync(grep, path.join(bin, "grep"));
  const oldPath = process.env.PATH;
  process.env.PATH = bin; // no rg -> grep fallback
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true }); fs.rmSync(bin, { recursive: true }); });
  for (const f of [".env", ".npmrc", "cert.p12", "visible.txt"]) fs.writeFileSync(path.join(dir, f), "NEEDLE=1\n");
  const out = await runTool({ name: "search", pattern: "NEEDLE", path: "." }, dir, new AbortController().signal);
  assert.match(out, /visible\.txt/);
  assert.doesNotMatch(out, /\.env|\.npmrc|cert\.p12/);
});

test("search and directory listing honor sensitive paths after resolution", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-sensitive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "secrets"));
  fs.writeFileSync(path.join(dir, "secrets", "entry.txt"), "example");
  fs.symlinkSync(path.join(dir, "secrets"), path.join(dir, "alias"), "junction");
  const signal = new AbortController().signal;
  assert.match(await runTool({ name: "list_dir", path: "alias" }, dir, signal), /^error:/);
  assert.match(await runTool({ name: "search", path: "alias", pattern: "example" }, dir, signal), /^error:/);
  assert.equal(needsPermission({ name: "search", path: "secrets" }), true);
  assert.match(await runTool({ name: "list_dir", path: "secrets" }, dir, signal), /entry\.txt/);
});

test("tool display filtering preserves prose and Markdown across delta boundaries", () => {
  const example = '~~~~md\n```tool\n{"name":"example"}\n```\n~~~~\n';
  const input = 'Antes\r\n```tool\r\n{"name":"read_file"}\r\n```\r\n' +
    'En medio\ntool\n  [{"name":"search","pattern":"}"}] después\n' +
    example + 'tool\nnormal\nAl final';
  const expected = 'Antes\r\nEn medio\n después\n' + example + 'tool\nnormal\nAl final';
  for (let split = 0; split <= input.length; split++) {
    let output = "";
    const stream = toolProseStream((chunk) => { output += chunk; });
    stream(input.slice(0, split));
    stream(input.slice(split), true);
    assert.equal(output, expected, `split at ${split}`);
  }
});

test("tool display filtering streams prose before an incomplete tool block", () => {
  for (const block of ['```tool\n{"name":', 'tool\n{"name":']) {
    let output = "";
    const stream = toolProseStream((chunk) => { output += chunk; });
    stream("Leyendo");
    assert.equal(output, "Leyendo");
    for (const char of "\n" + block) {
      stream(char);
      assert.ok("Leyendo\n".startsWith(output));
    }
    stream("", true);
    assert.equal(output, "Leyendo\n");
  }
});

test("parseToolCalls reports blocks missing name and handles escaped quotes in unfenced JSON", () => {
  const missing = parseToolCalls('```tool\n{"path":"a"}\n```');
  assert.equal(missing.calls.length, 0);
  assert.match(missing.errors[0], /bloque sin "name"/);

  const unfenced = parseToolCalls('tool\n[{"name":"write_file","path":"a.txt","content":"escaped \\"}\\" brace"}]');
  assert.equal(unfenced.errors.length, 0);
  assert.equal(unfenced.calls.length, 1);
  assert.equal(unfenced.calls[0].content, 'escaped "}" brace');

  const unclosed = parseToolCalls('tool\n{"name":"read_file"');
  assert.equal(unclosed.calls.length, 0);
  assert.equal(unclosed.errors.length, 1);
});

test("toolTitle and formatResults format every tool variant and errors", () => {
  assert.equal(toolTitle({ name: "run", command: "npm test" }), "run: npm test");
  assert.equal(toolTitle({ name: "gh", args: ["pr", "list", "--limit", "5"] }), "gh pr list --limit 5");
  assert.equal(toolTitle({ name: "gh", args: "bad" }), "gh ");
  assert.equal(toolTitle({ name: "search", pattern: "TODO" }), "search: TODO");
  assert.equal(toolTitle({ name: "delegate", assistant: "jarvis", task: "revisa\n  src/a.ts" }), "delegate → jarvis: revisa src/a.ts");
  assert.equal(toolTitle({ name: "delegate_status" }), "delegate_status: todos");
  assert.equal(toolTitle({ name: "delegate_status", id: "d2" }), "delegate_status: d2");
  assert.equal(toolTitle({ name: "list_dir" }), "list_dir: .");

  const formatted = formatResults(
    [{ call: { name: "read_file", path: "a.txt" }, output: "1\thola" }],
    ["JSON inválido"],
  );
  assert.match(formatted, /### read_file: a\.txt\n```\n1\thola\n```/);
  assert.match(formatted, /### bloque tool no válido\nJSON inválido/);
});

test("runTool enforces boundaries: abort, empty list_dir, non-regular/oversized reads, edit_file mismatches, gh args and unknown tools", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-edge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sig = new AbortController().signal;

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await runTool({ name: "list_dir" }, dir, aborted.signal), "error: cancelado");

  // Empty directory and filtering of .git / node_modules
  assert.equal(await runTool({ name: "list_dir" }, dir, sig), "(vacía)");
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "a.txt"), "hello hello");
  assert.equal(await runTool({ name: "list_dir" }, dir, sig), "a.txt\nsub/");

  // read_file rejects directories and files over MAX_READ_BYTES (5 MB sparse file)
  assert.match(await runTool({ name: "read_file", path: "sub" }, dir, sig), /no es un archivo normal/);
  const huge = path.join(dir, "huge.bin");
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, 5_000_001);
  assert.match(await runTool({ name: "read_file", path: "huge.bin" }, dir, sig), /archivo demasiado grande/);

  // write_file and edit_file reject live symlinks pointing inside the project without modifying the target
  fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "a-link.txt"));
  assert.match(await runTool({ name: "write_file", path: "a-link.txt", content: "overwritten" }, dir, sig), /enlace simbólico/);
  assert.match(await runTool({ name: "edit_file", path: "a-link.txt", old: "hello", new: "x" }, dir, sig), /enlace simbólico/);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello hello");
  assert.match(await runTool({ name: "edit_file", path: "a.txt", old: "missing", new: "x" }, dir, sig), /aparece 0 veces/);
  assert.match(await runTool({ name: "edit_file", path: "a.txt", old: "hello", new: "x" }, dir, sig), /aparece 2 veces/);
  assert.match(await runTool({ name: "edit_file", path: "a.txt", old: "", new: "x" }, dir, sig), /aparece 0 veces/);
  assert.match(await runTool({ name: "edit_file", path: "a.txt", old: "hello hello", new: "$&$1" }, dir, sig), /editado/);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "$&$1");

  // gh non-array args & unknown tool
  assert.match(await runTool({ name: "gh", args: "pr list" }, dir, sig), /"args" debe ser una lista/);
  assert.match(await runTool({ name: "nonexistent" }, dir, sig), /herramienta desconocida "nonexistent"/);
});

test("runTool run captures exit code, truncates huge output and cancels running processes", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dots-tools-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sig = new AbortController().signal;

  const failed = await runTool({ name: "run", command: "echo out; echo err >&2; exit 3" }, dir, sig);
  assert.match(failed, /out/);
  assert.match(failed, /err/);
  assert.match(failed, /\[exit 3\]/);

  const big = await runTool({ name: "run", command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('z'.repeat(13000))"` }, dir, sig);
  assert.match(big, /\[recortado, \d+ caracteres más\]/);

  const ac = new AbortController();
  const pendingKills = new Set<() => void>();
  const running = runTool({ name: "run", command: "sleep 30" }, dir, ac.signal, pendingKills);
  setTimeout(() => ac.abort(), 50);
  const cancelled = await running;
  assert.match(cancelled, /cancelado/);
  // The group's descendants can outlive the leader briefly; wait for the cleanup, well within the grace period.
  const deadline = Date.now() + TOOL_PROCESS_GRACE_MS - 500;
  while (pendingKills.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingKills.size, 0, "exited process group should clean up its pending kill hook");
});
