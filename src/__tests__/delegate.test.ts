import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelDelegations,
  describe,
  finishedMessage,
  progressLines,
  runDelegateTool,
  unsettledDelegations,
  waitDelegations,
  type DelegateDeps,
  type Delegation,
  type DelegationHost,
} from "../delegate.js";

function makeHost(depth = 0): DelegationHost {
  return { depth, delegations: new Map(), delegateSeq: 0 };
}

function makeDeps(overrides: Partial<DelegateDeps> = {}): DelegateDeps {
  return {
    choices: ["friday", "jarvis"],
    resolve: (assistant) => {
      if (assistant === "friday") return { id: "friday", name: "F.R.I.D.A.Y" };
      if (assistant === "jarvis") return { id: "jarvis", name: "J.A.R.V.I.S" };
      return undefined;
    },
    blocksInline: () => undefined,
    run: async (_d, _sig, hooks) => {
      hooks.started(false);
      return { reason: "end_turn", text: "ok" };
    },
    ...overrides,
  };
}

function makeDelegation(overrides: Partial<Delegation> = {}): Delegation {
  return {
    id: "d1",
    assistant: "jarvis",
    name: "J.A.R.V.I.S",
    task: "revisa\n  el   módulo",
    state: "done",
    createdAt: Date.now() - 2_000,
    endedAt: Date.now(),
    output: "resultado",
    shared: false,
    abort: new AbortController(),
    done: Promise.resolve(),
    ...overrides,
  };
}

test("describe covers all states, minute formatting, truncation, empty output and shared note", () => {
  const now = Date.now();
  const queued = makeDelegation({ state: "queued", shared: true, output: "" });
  const queuedText = describe(queued);
  assert.match(queuedText, /^\[encargo d1 · J\.A\.R\.V\.I\.S · en cola\]/);
  assert.match(queuedText, /Esperando a que J\.A\.R\.V\.I\.S quede libre/);
  assert.doesNotMatch(queuedText, /comparte una sola conversación/, "shared note only applies once started");

  const running = makeDelegation({ state: "running", startedAt: now - 125_000, shared: true });
  const runningText = describe(running);
  assert.match(runningText, /trabajando desde hace 2 min/);
  assert.match(runningText, /Sigue trabajando/);
  assert.match(runningText, /comparte una sola conversación/);

  const empty = makeDelegation({ state: "done", output: "   \n  " });
  assert.match(describe(empty), /\(sin respuesta\)/);

  const huge = makeDelegation({ state: "done", output: "x".repeat(12_050) });
  assert.match(describe(huge), /… \[recortado, 50 caracteres más\]$/);

  const failed = makeDelegation({ state: "failed", error: "boom", output: "" });
  const failedText = describe(failed);
  assert.match(failedText, /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · falló\]/);
  assert.match(failedText, /\n\nboom\n\n\(sin respuesta\)/);

  const cancelled = makeDelegation({ state: "cancelled", output: "" });
  assert.match(describe(cancelled), /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · cancelado\]/);

  const timedOut = makeDelegation({ state: "timeout", output: "" });
  assert.match(describe(timedOut, 120_000), /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · tiempo agotado \(2 min\)\]/);
});

test("runDelegateTool validates tool name, assistant, task, depth and blocksInline", async () => {
  const host = makeHost();
  const sig = new AbortController().signal;
  const deps = makeDeps();

  assert.match(await runDelegateTool(host, { name: "other" }, sig, deps), /^error: herramienta desconocida "other"/);
  assert.match(
    await runDelegateTool(host, { name: "delegate", assistant: "nope", task: "x" }, sig, deps),
    /^error: "assistant" debe ser "friday" o "jarvis"/,
  );
  assert.match(
    await runDelegateTool(host, { name: "delegate", assistant: "jarvis", task: "   " }, sig, deps),
    /^error: "task" debe ser un texto con la tarea/,
  );
  assert.match(
    await runDelegateTool(host, { name: "delegate", assistant: "jarvis", task: 123 }, sig, deps),
    /^error: "task" debe ser un texto con la tarea/,
  );

  const nested = makeHost(1);
  assert.match(
    await runDelegateTool(nested, { name: "delegate", assistant: "jarvis", task: "sub" }, sig, deps),
    /^error: .*profundidad máxima 1/,
  );

  const blockedDeps = makeDeps({ blocksInline: () => "conversación compartida bloqueada" });
  assert.equal(
    await runDelegateTool(host, { name: "delegate", assistant: "friday", task: "sub" }, sig, blockedDeps),
    "error: conversación compartida bloqueada",
  );
});

test("delegate runner failures settle as failed unless aborted, and caller abort abandons wait without cancelling task", async () => {
  const host = makeHost();
  const sig = new AbortController().signal;

  // Runner throws normally -> failed state with error message.
  const failRes = await runDelegateTool(
    host,
    { name: "delegate", assistant: "jarvis", task: "fallará" },
    sig,
    makeDeps({
      run: async (_d, _s, hooks) => {
        hooks.started(true);
        throw new Error("fallo interno");
      },
    }),
  );
  assert.match(failRes, /^error: \[encargo d1 · J\.A\.R\.V\.I\.S · falló\]/);
  assert.match(failRes, /fallo interno/);
  assert.match(failRes, /comparte una sola conversación/);

  // Runner throws after abort -> settles as cancelled (not failed), late hooks.started is ignored.
  let rejectRun!: (e: Error) => void;
  let lateHooks!: { started: (shared: boolean) => void };
  const abortDeps = makeDeps({
    run: (_d, _s, hooks) => {
      lateHooks = hooks;
      return new Promise((_, reject) => { rejectRun = reject; });
    },
  });
  await runDelegateTool(host, { name: "delegate", assistant: "jarvis", task: "cancelable", wait: "false" }, sig, abortDeps);
  const d2 = host.delegations.get("d2")!;
  cancelDelegations(host);
  lateHooks.started(true); // ignored because already cancelled
  assert.equal(d2.state, "cancelled");
  assert.equal(d2.shared, false);
  rejectRun(new Error("aborted in runner"));
  await d2.done;
  assert.equal(d2.state, "cancelled");

  // Caller signal aborts while waiting -> returns warning while task continues running.
  let resolveSlow!: (v: { reason: "end_turn"; text: string }) => void;
  const caller = new AbortController();
  const slowWait = runDelegateTool(
    host,
    { name: "delegate", assistant: "jarvis", task: "lento", wait: true },
    caller.signal,
    makeDeps({
      run: (_d, _s, hooks) => {
        hooks.started(false);
        return new Promise((resolve) => { resolveSlow = resolve; });
      },
    }),
  );
  caller.abort();
  const abandoned = await slowWait;
  assert.match(abandoned, /^error: dejaste de esperar al encargo d3, pero J\.A\.R\.V\.I\.S sigue trabajando/);
  const d3 = host.delegations.get("d3")!;
  assert.equal(d3.state, "running");
  resolveSlow({ reason: "end_turn", text: "terminado después" });
  await d3.done;
  assert.equal(d3.state, "done");
});

test("delegate_status handles empty list, unknown id, string wait and queued inline blockers", async () => {
  const host = makeHost();
  const sig = new AbortController().signal;
  const deps = makeDeps();

  assert.equal(await runDelegateTool(host, { name: "delegate_status" }, sig, deps), "No hay encargos en esta sesión.");
  assert.equal(await runDelegateTool(host, { name: "delegate_status", id: "d9" }, sig, deps), 'error: no hay ningún encargo "d9"');

  let finish!: (v: { reason: "end_turn"; text: string }) => void;
  const queuedDeps = makeDeps({
    run: () => new Promise((resolve) => { finish = resolve; }),
  });
  await runDelegateTool(host, { name: "delegate", assistant: "friday", task: "en cola", wait: false }, sig, queuedDeps);
  assert.match(
    await runDelegateTool(host, { name: "delegate_status", id: "missing" }, sig, queuedDeps),
    /^error: no hay ningún encargo "missing" \(hay: d1\)/,
  );

  // Blocked inline on queued wait="true"
  const blockedWait = await runDelegateTool(
    host,
    { name: "delegate_status", id: "d1", wait: "true" },
    sig,
    makeDeps({ blocksInline: () => "bloqueo en cola" }),
  );
  assert.equal(blockedWait, "error: bloqueo en cola");

  // enterWait returning error on queued wait=true
  const waitErr = await runDelegateTool(
    host,
    { name: "delegate_status", id: "d1", wait: true },
    sig,
    makeDeps({ enterWait: () => ({ error: "espera recíproca" }) }),
  );
  assert.equal(waitErr, "error: espera recíproca");

  // enterWait returning leave() is cleaned up after wait completes
  let left = 0;
  const waiting = runDelegateTool(
    host,
    { name: "delegate_status", id: "d1", wait: "true" },
    sig,
    makeDeps({ enterWait: () => ({ leave: () => { left++; } }) }),
  );
  finish({ reason: "end_turn", text: "hecho" });
  assert.match(await waiting, /hecho/);
  assert.equal(left, 1);
});

test("unsettledDelegations, progressLines, finishedMessage and waitDelegations coordinate end-of-turn collection", async () => {
  const host = makeHost();
  const since = 10_000;
  const oldDone = makeDelegation({ id: "d1", state: "done", endedAt: 9_000, collected: false });
  const recentDone = makeDelegation({ id: "d2", state: "done", endedAt: 10_500, collected: false, output: "listo 2" });
  const collected = makeDelegation({ id: "d3", state: "done", endedAt: 10_600, collected: true, output: "ya recogido" });
  let resolveActive!: () => void;
  const active = makeDelegation({
    id: "d4",
    state: "running",
    endedAt: undefined,
    done: new Promise<void>((r) => { resolveActive = r; }),
  });
  for (const d of [oldDone, recentDone, collected, active]) host.delegations.set(d.id, d);

  assert.deepEqual(unsettledDelegations(host, since).map((d) => d.id), ["d2", "d4"]);
  assert.match(progressLines([recentDone]), /^- d2 → J\.A\.R\.V\.I\.S: terminado en \d+ s — revisa el módulo$/);

  let ticks = 0;
  const ac = new AbortController();
  const waitPromise = waitDelegations([active], ac.signal, () => { ticks++; }, 15);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(ticks >= 1, "periodic progress callback should fire while waiting");
  active.state = "done";
  active.output = "listo 4";
  resolveActive();
  await waitPromise;

  const summary = finishedMessage([recentDone, active]);
  assert.match(summary, /\[dots-acp\] Encargos terminados:/);
  assert.match(summary, /listo 2/);
  assert.match(summary, /listo 4/);
  assert.equal(recentDone.collected, true);
  assert.equal(active.collected, true);
  assert.deepEqual(unsettledDelegations(host, since), []);

  // Aborting waitDelegations stops immediately without calling onProgress after abort.
  const stuck = makeDelegation({ id: "d5", state: "running", done: new Promise(() => {}) });
  const abortAc = new AbortController();
  abortAc.abort();
  let afterAbort = 0;
  await waitDelegations([stuck], abortAc.signal, () => { afterAbort++; }, 10);
  assert.equal(afterAbort, 0);
});
