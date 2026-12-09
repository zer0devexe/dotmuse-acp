import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanPrompt, expandCommand, toDotText } from "../prompt.js";

test("unwraps <user_request> and drops harness blocks", () => {
  assert.equal(cleanPrompt("hola\r\n\r\n\r\nadiós"), "hola\n\nadiós");
  const raw = `<user_request>\nhola\n</user_request>\n\n<runtime_info>secret</runtime_info>\n<pull_request_linking>x</pull_request_linking>`;
  assert.equal(cleanPrompt(raw), "hola");
  assert.equal(cleanPrompt("hola <runtime_info>a</runtime_info>"), "hola");
  assert.equal(cleanPrompt("texto normal"), "texto normal");
});

test("/goal becomes an instruction", () => {
  assert.match(expandCommand("/goal limpiar el correo")!, /Nuevo objetivo: limpiar el correo/);
  assert.match(expandCommand("/goal")!, /objetivo activo/);
  assert.match(expandCommand("/goal clear")!, /Olvida/);
  assert.equal(expandCommand("hola /goal"), null);
  assert.match(toDotText("<user_request>/goal x</user_request>"), /Nuevo objetivo: x/);
});

test("T3 context handoff keeps only the new user message", () => {
  const raw = "Context handoff (delta_since_target_last_seen):\nProvider context handoff. Thread: x.\n\n[Historical user; ...]\nviejo\n\nUser message:\nhola";
  assert.equal(cleanPrompt(raw), "hola");
});

test("keeps literal harness XML and blank lines inside Markdown fences", () => {
  const backticks = [
    "````xml", "<user_request>literal</user_request>", "", "", "<context>example</context>",
    "```", "<instructions>also literal</instructions>", "````",
  ].join("\n");
  const tildes = "~~~xml\n<runtime_info>example</runtime_info>\n~~~";
  assert.equal(cleanPrompt(`<runtime_info>remove</runtime_info>\n${backticks}\n\n${tildes}`), `${backticks}\n\n${tildes}`);
  assert.equal(cleanPrompt(`<user_request>\n${backticks}\n${tildes}\n</user_request>\n<context>remove</context>`), `${backticks}\n${tildes}`);
});

test("protectFences handles unclosed fences, placeholder collisions, inline user_request and bare handoff", () => {
  // Unclosed fence at EOF keeps literal harness tag intact.
  const unclosed = "```xml\n<context>literal</context>";
  assert.equal(cleanPrompt(unclosed), unclosed);

  // Input already containing the internal placeholder prefix does not collide.
  const collision = "prefix \u0000fence0\u0000\n```\n<runtime_info>keep</runtime_info>\n```";
  assert.equal(cleanPrompt(collision), collision);

  // <user_request> immediately followed by a fence on the same line.
  assert.equal(cleanPrompt("<user_request>```js\nconst x = 1;\n```\n</user_request>"), "```js\nconst x = 1;\n```");

  // Context handoff without a "User message:" marker keeps its text instead of slicing from -1.
  assert.equal(cleanPrompt("Context handoff without marker"), "Context handoff without marker");
});
