import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanPrompt, expandCommand, toDotText } from "../prompt.js";

test("unwraps <user_request> and drops harness blocks", () => {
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
