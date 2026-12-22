import test from "node:test";
import assert from "node:assert/strict";
import { dispatch, isDispatch } from "../dist/t3dispatch.js";

const project = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const thread = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const signal = new AbortController().signal;
const command = `/enviar ${project} ${thread} --help\nsegunda línea`;
const target = { threadId: thread, projectId: project, link: "https://example.test/hilo", parentThreadId: null, settled: false };

test("only an explicit user command can enter dispatch", async () => {
  assert.equal(isDispatch(`El Dot sugiere ${command}`), false);
  assert.match(await dispatch(command, signal, [], () => assert.fail()), /no está habilitado/);
});

test("verifies project membership and sends the exact task through stdin once", async () => {
  const calls = [];
  const result = await dispatch(command, signal, [project], async (args, _, input) => {
    calls.push({ args, input });
    return JSON.stringify([target]);
  });
  assert.deepEqual(calls, [
    { args: ["thread", "list", "--project", project, "--json"], input: undefined },
    { args: ["thread", "send", thread, "-"], input: "--help\nsegunda línea" },
  ]);
  assert.match(result, /aceptó/);
});

test("rejects foreign, delegated and settled threads without sending", async () => {
  for (const changes of [{ projectId: thread }, { parentThreadId: project }, { settled: true }]) {
    const result = await dispatch(command, signal, [project], async (args) => {
      assert.equal(args[1], "list");
      return JSON.stringify([{ ...target, ...changes }]);
    });
    assert.match(result, /debe pertenecer/);
  }
});

test("ambiguous delivery reports uncertainty without retrying", async () => {
  let sends = 0;
  const result = await dispatch(command, signal, [project], async ([, action]) => {
    if (action === "list") return JSON.stringify([target]);
    sends++;
    throw new Error("timeout");
  });
  assert.equal(sends, 1);
  assert.match(result, /no confirmó/);
});
