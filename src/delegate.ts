// `delegate` / `delegate_status`: an assistant hands a subtask to another assistant (or to itself in
// a new conversation). The runner that actually starts the internal session lives in agent.ts; this
// module owns the bookkeeping: limits, waiting, timeouts, cancellation and the text the caller sees.

import type { ToolCall } from "./tools.js";

const posInt = (v: string | undefined, def: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : def;
};
/** How long one delegated task may run before it is cancelled (DOTS_DELEGATE_TIMEOUT_MS, default 20 min). */
export const DELEGATE_TIMEOUT_MS = posInt(process.env.DOTS_DELEGATE_TIMEOUT_MS, 20 * 60_000, 24 * 3_600_000);
/** Delegated tasks running (or queued) at once per session (DOTS_DELEGATE_MAX_ACTIVE, default 2). */
export const MAX_ACTIVE_DELEGATIONS = posInt(process.env.DOTS_DELEGATE_MAX_ACTIVE, 2, 8);
/** A delegated session cannot delegate again. */
export const MAX_DELEGATE_DEPTH = 1;
const MAX_RESULT_CHARS = 12_000;
const MAX_KEPT = 20;

export type DelegateState = "queued" | "running" | "done" | "failed" | "cancelled" | "timeout";
export type Delegation = {
  id: string;
  assistant: string;
  name: string;
  task: string;
  state: DelegateState;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  output: string;
  /** The assistant's web conversation was shared, so this task waited for its turn instead of running in parallel. */
  shared: boolean;
  error?: string;
  /** The delegating assistant already received this task's final result. */
  collected?: boolean;
  abort: AbortController;
  done: Promise<void>;
};

/** The delegating session's bookkeeping (kept on the ACP Session). */
export type DelegationHost = {
  depth: number;
  delegations: Map<string, Delegation>;
  delegateSeq: number;
};

export type DelegateTarget = { id: string; name: string };
export type DelegateRunHooks = {
  /** The internal session got its web conversation and started working; `shared` as in Delegation. */
  started: (shared: boolean) => void;
};
export type DelegateRunner = (d: Delegation, signal: AbortSignal, hooks: DelegateRunHooks) => Promise<{ reason: "end_turn" | "cancelled"; text: string }>;

export type InlineWait = { error: string } | { leave: () => void };

export type DelegateDeps = {
  resolve: (assistant: unknown) => DelegateTarget | undefined;
  /** Valid values for "assistant", for error messages. */
  choices: string[];
  /**
   * Why a task for `target` cannot run alongside this turn: the target is this same assistant and its
   * one web conversation is shared, so the task would only start once this turn is over.
   */
  blocksInline: (targetId: string) => string | undefined;
  enterWait?: (targetId: string) => InlineWait | undefined;
  run: DelegateRunner;
  timeoutMs?: number;
  maxActive?: number;
};

const ACTIVE: DelegateState[] = ["queued", "running"];
// A terminated delegation still occupies a slot until its runner releases resources.
const running = new WeakSet<Delegation>();
const isActive = (d: Delegation) => ACTIVE.includes(d.state);
const seconds = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

function stateLabel(d: Delegation, timeoutMs: number): string {
  const now = Date.now();
  switch (d.state) {
    case "queued": return "en cola";
    case "running": return `trabajando desde hace ${seconds(now - (d.startedAt ?? d.createdAt))}`;
    case "done": return `terminado en ${seconds((d.endedAt ?? now) - d.createdAt)}`;
    case "failed": return "falló";
    case "cancelled": return "cancelado";
    case "timeout": return `tiempo agotado (${seconds(timeoutMs)})`;
  }
}

const sharedNote = (d: Delegation) =>
  `Nota: ${d.name} comparte una sola conversación web, así que este encargo esperó su turno y se ejecutó en serie, no en paralelo.`;

function cap(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… [recortado, ${text.length - MAX_RESULT_CHARS} caracteres más]` : text;
}

/** What the delegating assistant reads back for one task. Failures start with "error:" so the tool shows as failed. */
export function describe(d: Delegation, timeoutMs = DELEGATE_TIMEOUT_MS): string {
  const failed = d.state === "failed" || d.state === "cancelled" || d.state === "timeout";
  const head = `${failed ? "error: " : ""}[encargo ${d.id} · ${d.name} · ${stateLabel(d, timeoutMs)}]`;
  const parts = [head];
  if (d.state === "queued") parts.push(`Esperando a que ${d.name} quede libre; empezará en cuanto termine lo que está haciendo.`);
  if (d.state === "running") parts.push(`Sigue trabajando. Consulta otra vez con delegate_status {"id": "${d.id}", "wait": true} para esperar el resultado.`);
  if (d.error) parts.push(d.error);
  if (!isActive(d)) parts.push(d.output.trim() ? cap(d.output.trim()) : "(sin respuesta)");
  if (d.shared && d.state !== "queued") parts.push(sharedNote(d));
  return parts.join("\n\n");
}

/** describe(), noting that the assistant got the final result (so the end of the turn does not resend it). */
function report(d: Delegation, timeoutMs?: number): string {
  if (!isActive(d)) d.collected = true;
  return describe(d, timeoutMs);
}

/**
 * Tasks the delegating assistant still has to hear about: queued or running, or finished since `since`
 * (the start of the client's turn) without their result reaching it.
 */
export function unsettledDelegations(host: DelegationHost, since: number): Delegation[] {
  return [...host.delegations.values()].filter((d) => !d.collected && (isActive(d) || (d.endedAt ?? 0) >= since));
}

/** One line per task with its state, for progress shown to the user. */
export function progressLines(ds: Delegation[], timeoutMs = DELEGATE_TIMEOUT_MS): string {
  return ds.map((d) => `- ${d.id} → ${d.name}: ${stateLabel(d, timeoutMs)} — ${d.task.replace(/\s+/g, " ").slice(0, 80)}`).join("\n");
}

/**
 * Waits until every task in `ds` ended or `signal` aborts, calling `onProgress` when one ends and
 * every `tickMs` meanwhile.
 */
export async function waitDelegations(ds: Delegation[], signal: AbortSignal, onProgress: () => void, tickMs = 15_000): Promise<void> {
  const tick = setInterval(onProgress, tickMs);
  try {
    await Promise.all(ds.map((d) => waitFor(d, signal).then(() => { if (!signal.aborted) onProgress(); })));
  } finally {
    clearInterval(tick);
  }
}

/** The message that hands the results of `ds` (all finished) back to the delegating assistant. */
export function finishedMessage(ds: Delegation[], timeoutMs?: number): string {
  const results = ds.map((d) => report(d, timeoutMs)).join("\n\n---\n\n");
  return `[dots-acp] Encargos terminados:\n\n${results}\n\nIntegra, verifica (ejecuta tests) y termina el trabajo.`;
}

/** Cancels every queued or running task of this session (the client cancelled it, or the agent is closing). */
export function cancelDelegations(host: DelegationHost) {
  for (const d of host.delegations.values()) if (isActive(d)) d.abort.abort();
}

/** Resolves when `d` ends or `signal` aborts (waiting is abandoned, the task keeps running). */
function waitFor(d: Delegation, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  let onAbort!: () => void;
  const aborted = new Promise<void>((r) => { onAbort = r; signal.addEventListener("abort", onAbort, { once: true }); });
  return Promise.race([d.done, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

function prune(host: DelegationHost) {
  const finished = [...host.delegations.values()].filter((d) => !isActive(d) && !running.has(d) && d.collected === true);
  for (const d of finished.slice(0, Math.max(0, host.delegations.size - MAX_KEPT + 1))) host.delegations.delete(d.id);
}

function start(host: DelegationHost, target: DelegateTarget, task: string, deps: DelegateDeps): Delegation {
  const timeoutMs = deps.timeoutMs ?? DELEGATE_TIMEOUT_MS;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const d: Delegation = {
    id: `d${++host.delegateSeq}`, assistant: target.id, name: target.name, task, state: "queued",
    createdAt: Date.now(), output: "", shared: false, abort: new AbortController(), done,
  };
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([d.abort.signal, timeout]);
  const onTimeout = () => settle("timeout");
  const onCancel = () => settle("cancelled");
  function settle(state: Exclude<DelegateState, "queued" | "running">, output = "", error?: string) {
    if (!isActive(d)) return;
    d.state = state;
    d.output = output;
    if (error !== undefined) d.error = error;
    d.endedAt = Date.now();
    timeout.removeEventListener("abort", onTimeout);
    d.abort.signal.removeEventListener("abort", onCancel);
    resolveDone();
  }
  timeout.addEventListener("abort", onTimeout, { once: true });
  d.abort.signal.addEventListener("abort", onCancel, { once: true });
  host.delegations.set(d.id, d);
  running.add(d);
  void (async () => {
    try {
      const r = await deps.run(d, signal, {
        started: (shared) => {
          if (d.state !== "queued") return;
          d.state = "running";
          d.startedAt = Date.now();
          d.shared = shared;
        },
      });
      settle(d.abort.signal.aborted || r.reason === "cancelled" ? "cancelled" : "done", r.text);
    } catch (e: any) {
      if (d.abort.signal.aborted) settle("cancelled");
      else settle("failed", "", String(e?.message ?? e));
    } finally {
      running.delete(d);
    }
  })();
  return d;
}

async function delegate(host: DelegationHost, call: ToolCall, signal: AbortSignal, deps: DelegateDeps): Promise<string> {
  if (signal.aborted) return "error: turno cancelado";
  if (host.depth >= MAX_DELEGATE_DEPTH) {
    return "error: estás haciendo un encargo de otro asistente y un encargado no puede delegar (profundidad máxima 1). Hazlo tú o explica en tu respuesta qué falta.";
  }
  const target = deps.resolve(call.assistant);
  if (!target) return `error: "assistant" debe ser ${deps.choices.map((c) => `"${c}"`).join(" o ")}`;
  const task = typeof call.task === "string" ? call.task.trim() : "";
  if (!task) return `error: "task" debe ser un texto con la tarea`;
  const wait = call.wait !== false && call.wait !== "false";
  const active = [...host.delegations.values()].filter((d) => running.has(d));
  const max = deps.maxActive ?? MAX_ACTIVE_DELEGATIONS;
  if (active.length >= max) {
    return `error: ya hay ${active.length} encargos en marcha (${active.map((d) => `${d.id} → ${d.name}`).join(", ")}); el máximo es ${max}. Espera a que acabe uno con delegate_status {"id", "wait": true}.`;
  }
  // Refused with or without wait: waiting would deadlock, and not waiting would leave a task that only
  // starts after this turn, when nobody is there to collect it or answer its permission prompts.
  const blocked = deps.blocksInline(target.id);
  if (blocked) return `error: ${blocked}`;
  const inline = wait ? deps.enterWait?.(target.id) : undefined;
  if (inline && "error" in inline) return `error: ${inline.error}`;
  try {
    prune(host);
    if (host.delegations.size >= MAX_KEPT) {
      return "error: se alcanzó el límite de encargos guardados. Recoge los encargos terminados con delegate_status antes de iniciar otros.";
    }
    const d = start(host, target, task, deps);
    if (!wait) {
      return `Encargo ${d.id} enviado a ${d.name}. Sigue con lo tuyo y recoge el resultado con delegate_status {"id": "${d.id}", "wait": true} antes de dar tu respuesta final. Si terminas antes, dots-acp esperará a que acabe y te enviará el resultado para que lo integres y lo verifiques.`;
    }
    await waitFor(d, signal);
    return isActive(d)
      ? `error: dejaste de esperar al encargo ${d.id}, pero ${d.name} sigue trabajando. Recógelo con delegate_status {"id": "${d.id}", "wait": true}.`
      : report(d, deps.timeoutMs);
  } finally {
    inline?.leave();
  }
}

async function status(host: DelegationHost, call: ToolCall, signal: AbortSignal, deps: DelegateDeps): Promise<string> {
  const id = typeof call.id === "string" ? call.id.trim() : "";
  if (!id) {
    if (!host.delegations.size) return "No hay encargos en esta sesión.";
    return [...host.delegations.values()].map((d) => `- ${d.id} → ${d.name}: ${stateLabel(d, deps.timeoutMs ?? DELEGATE_TIMEOUT_MS)} — ${d.task.replace(/\s+/g, " ").slice(0, 80)}`).join("\n");
  }
  const d = host.delegations.get(id);
  if (!d) return `error: no hay ningún encargo "${id}"${host.delegations.size ? ` (hay: ${[...host.delegations.keys()].join(", ")})` : ""}`;
  if (call.wait === true || call.wait === "true") {
    const blocked = d.state === "queued" ? deps.blocksInline(d.assistant) : undefined;
    if (blocked) return `error: ${blocked}`;
    const inline = d.state === "queued" ? deps.enterWait?.(d.assistant) : undefined;
    if (inline && "error" in inline) return `error: ${inline.error}`;
    try {
      await waitFor(d, signal);
    } finally {
      inline?.leave();
    }
  }
  return report(d, deps.timeoutMs);
}

/** Runs a delegate or delegate_status call for `host` and returns the text for the assistant. */
export function runDelegateTool(host: DelegationHost, call: ToolCall, signal: AbortSignal, deps: DelegateDeps): Promise<string> {
  if (call.name === "delegate") return delegate(host, call, signal, deps);
  if (call.name === "delegate_status") return status(host, call, signal, deps);
  return Promise.resolve(`error: herramienta desconocida "${call.name}"`);
}
