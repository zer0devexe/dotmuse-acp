import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import fs from "node:fs";
import { Readable, Writable, PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError, type AgentContext, type SessionUpdate } from "@agentclientprotocol/sdk";
import { toDotText, AVAILABLE_COMMANDS } from "./prompt.js";
import { backend, closeContext, DOTS_NAME, parseMs, RESPONSE_TIMEOUT_MS, type SendOptions } from "./browser.js";
import { promptViaDaemon, registerToolSession, type ToolSessionClient } from "./mcp/client.js";
import { PROJECT_TOOLS, type ToolActivity, type ToolEvent } from "./mcp/tool-sessions.js";
import { TOOLS_ENABLED, MAX_TOOL_STEPS, toolInstructions, parseToolCalls, toolProseStream, runTool, formatResults, needsPermission, toolKind, toolTitle, isDelegateTool, delegateGuide, type TeamInfo, type ToolCall } from "./tools.js";
import { KeyedLock } from "./sessions.js";
import { cancelDelegations, runDelegateTool, unsettledDelegations, waitDelegations, finishedMessage, progressLines, MAX_ACTIVE_DELEGATIONS, MAX_DELEGATE_DEPTH, type Delegation, type DelegateRunHooks, type DelegationHost } from "./delegate.js";

/** The assistants offered in the client's model picker, each driving its own web chat. */
/**
 * Display names come from env or from config.json in the data dir, e.g.
 * {"names": {"dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S"}}.
 */
function userNames(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.names ?? {}; } catch { return {}; }
}
const NAMES = userNames();
/** Model ids can be renamed too ({"ids": {"dot": "friday"}}) for clients that cached older ids. */
function userIds(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.ids ?? {}; } catch { return {}; }
}
const IDS = userIds();
const ASSISTANTS: { id: string; name: string; backend: Backend }[] = [
  { id: IDS.dot || "dot", name: process.env.DOTS_DOT_NAME?.trim() || NAMES.dot || "Dot", backend: "chatgpt" },
  { id: IDS.muse || "muse", name: process.env.DOTS_MUSE_NAME?.trim() || NAMES.muse || "Muse", backend: "meta" },
];
/** Other model ids still accepted from clients that remember them. */
const ALIASES: Record<string, string> = Object.fromEntries(
  [["dot", ASSISTANTS[0].id], ["muse", ASSISTANTS[1].id], ["friday", ASSISTANTS[0].id], ["jarvis", ASSISTANTS[1].id]].filter(([a, id]) => a !== id));
const resolveId = (id: unknown) => (typeof id === "string" ? ALIASES[id] ?? id : "");
const DEFAULT_ASSISTANT = ASSISTANTS.find((a) => a.backend === BACKEND)!.id;
const assistant = (id: string) => ASSISTANTS.find((a) => a.id === resolveId(id)) ?? ASSISTANTS[0];
/** Unstable ACP `models` field: some clients (T3 Code) build their model list from it. */
const modelState = (current: string) => ({ currentModelId: current, availableModels: ASSISTANTS.map((a) => ({ modelId: a.id, name: a.name })) });
const modelConfig = (current: string) => [{
  id: "model", name: "Model", category: "model", type: "select" as const,
  currentValue: current, options: ASSISTANTS.map((a) => ({ value: a.id, name: a.name })),
}];
/** Transport for F.R.I.D.A.Y: env wins, then config.json {"transport": "mcp-events"}. Muse always uses the browser. */
function configTransport(): string | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.transport; } catch { return undefined; }
}
const MCP = (process.env.DOTS_TRANSPORT ?? configTransport()) === "mcp-events";
const MCP_TOOLS = process.env.DOTS_MCP_TOOLS;
/** Test mode (see test/README.md): no browser, echo the prompt back. */
const FAKE = process.env.DOTS_ACP_FAKE === "1";
/** Test mode: scripted replies (SCRIPT:[...] in the first message of a session) and the text tool loop. */
const FAKE_AGENT = FAKE && process.env.DOTS_ACP_FAKE_AGENT === "1";
/** Test mode: backends whose fake chat is shared by every session (like the real Dot). Default: all. */
const FAKE_SHARED = new Set((process.env.DOTS_ACP_FAKE_SHARED ?? "chatgpt,meta").split(",").map((b) => b.trim()));
type FakeStep = string | { reply: string; delay?: number; echo?: boolean };
const fakeScripts = new Map<string, FakeStep[]>();
/**
 * Scripted fake assistant: the first message of a session may carry a line `SCRIPT:[step, ...]`; each
 * send answers with the next step: a string, "$ECHO" (the message received) or {reply, delay?, echo?}
 * (echo: append the message received).
 */
function fakeScriptReply(sessionId: string, msg: string): { reply: string; delay?: number } {
  let steps = fakeScripts.get(sessionId);
  if (!steps) {
    const m = /^SCRIPT:(.*)$/m.exec(msg);
    try { steps = m ? JSON.parse(m[1]) : undefined; } catch {}
    if (!Array.isArray(steps)) return { reply: msg };
    fakeScripts.set(sessionId, steps);
  }
  const step = steps.shift();
  if (step === undefined) return { reply: "(fin del guion)" };
  if (step === "$ECHO") return { reply: msg };
  const { reply, delay, echo } = typeof step === "string" ? { reply: step, delay: 0, echo: false } : step;
  return { reply: echo ? reply + msg : reply, delay };
}
async function fakeTurn(
  text: string | { reply: string; delay?: number },
  onChunk: (t: string) => void,
  signal: AbortSignal,
  opts?: SendOptions,
): Promise<"end_turn" | "cancelled"> {
  const sleepAbortable = async (ms: number) => {
    try { await sleep(ms, undefined, { signal }); }
    catch (e) { if (!signal.aborted) throw e; }
  };
  const { reply, delay: stepDelay = 0 } = typeof text === "string" ? { reply: text } : text;
  const delay = Number(process.env.DOTS_ACP_FAKE_DELAY_MS ?? 0) + stepDelay;
  if (delay > 0) await sleepAbortable(delay);
  if (signal.aborted) return "cancelled";
  onChunk(reply);
  if (opts?.toolActivity) {
    const toolQuietMs = parseMs(process.env.DOTS_MCP_TOOL_QUIET_MS, 0);
    while (!signal.aborted) {
      const activity = await opts.toolActivity(true);
      const active = activity.activeCalls > 0;
      const remaining = activity.lastCallAt !== null ? toolQuietMs - (Date.now() - activity.lastCallAt) : 0;
      if (!active && remaining <= 0) break;
      await sleepAbortable(active ? 50 : Math.min(50, Math.max(10, remaining)));
    }
    if (signal.aborted) return "cancelled";
  }
  return "end_turn";
}

/** mcp-events transport: one turn through the local daemon. */
async function mcpTurn(sessionId: string, text: string, onChunk: (t: string) => void, signal: AbortSignal, toolToken?: string): Promise<"end_turn" | "cancelled"> {
  const timeout = AbortSignal.timeout(RESPONSE_TIMEOUT_MS);
  const both = AbortSignal.any([signal, timeout]);
  for await (const m of promptViaDaemon(sessionId, randomUUID(), text, both, undefined, undefined, toolToken)) if (m.text) onChunk(m.text);
  if (signal.aborted) return "cancelled";
  if (timeout.aborted) onChunk("\n\n[dots-acp] Tiempo de espera agotado esperando t3_reply.");
  return "end_turn";
}
import { log } from "./log.js";
import { DEBUG, ensurePrivateDir, preview, writePrivateFile } from "./secure.js";
import nodePath from "node:path";
import { DATA_DIR } from "./paths.js";
import { StringDecoder } from "node:string_decoder";
import { BACKEND, type Backend } from "./selectors.js";
import { SHUTDOWN_TIMEOUT_MS, drainWithTimeout } from "./shutdown.js";

export type Session = {
  assistant: string; abort?: AbortController; busy: Promise<unknown>; cwd: string; primed: Set<string>; alwaysAllow: Set<string>;
  /** 0 for client sessions, 1 for the internal session of a delegated task. */
  depth?: number;
  /** Tasks this session handed to other assistants (see delegate.ts). */
  delegations?: Map<string, Delegation>;
  delegateSeq?: number;
  /** While a turn runs: the backend whose web conversation it holds and whether other sessions share it. */
  holding?: { backend: Backend; shared: boolean };
};
const newSession = (assistant: string, cwd: string): Session =>
  ({ assistant, busy: Promise.resolve(), cwd, primed: new Set(), alwaysAllow: new Set(), depth: 0, delegations: new Map(), delegateSeq: 0 });
const delegationHost = (s: Session): DelegationHost => {
  s.depth ??= 0;
  s.delegations ??= new Map();
  s.delegateSeq ??= 0;
  return s as DelegationHost;
};
const sessions = new Map<string, Session>();
const fakeLock = new KeyedLock();

/** Logs the method (and error replies) of each incoming JSON-RPC line, to debug client handshakes. */
function tapStdin() {
  const tap = new PassThrough();
  const decoder = new StringDecoder("utf8");
  let buf = "";
  process.stdin.on("data", (c: Buffer) => {
    buf += decoder.write(c);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      // Params (initialize, session/new with MCP server env, prompts...) may hold secrets:
      // only method names by default, full detail with DOTS_DEBUG=1.
      try {
        const m = JSON.parse(line);
        const detail = DEBUG && m.method !== "session/prompt" ? JSON.stringify(m.params ?? m.result ?? m.error ?? {}).slice(0, 300)
          : m.error ? JSON.stringify({ code: m.error.code, message: String(m.error.message ?? "").slice(0, 120) }) : "";
        log(`<- ${m.method ?? "respuesta"} ${detail}`);
      } catch {}
    }
  });
  process.stdin.pipe(tap);
  return tap;
}

/** Registers a session (new or reattached) and advertises slash commands to the client. */
function openSession(client: any, sessionId: string, cwd?: string): string {
  const dir = typeof cwd === "string" && cwd ? cwd : process.cwd();
  const s = sessions.get(sessionId);
  if (!s) sessions.set(sessionId, newSession(DEFAULT_ASSISTANT, dir));
  else if (cwd) s.cwd = dir;
  setTimeout(() => {
    void client?.notify?.("session/update", {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands: AVAILABLE_COMMANDS },
    });
  }, 0);
  return sessionId;
}

export type Turn = (text: string, onChunk: (t: string) => void, opts?: SendOptions & { toolToken?: string }) => Promise<"end_turn" | "cancelled">;

export type AgentLoopOptions = {
  turnCwd?: string;
  /** True when another session wrote to this shared web chat since our last turn. */
  contextSwitched?: boolean;
  /** Called once the first step of this turn actually reached the assistant. */
  onFirstStepSent?: () => void;
  /** Delegate tools for this session: who it can delegate to ("delegated" when it is itself a delegated task) and the runner. */
  team?: TeamInfo | "delegated";
  delegate?: (call: ToolCall, signal: AbortSignal) => Promise<string>;
  /** Why a delegate call would be refused anyway (checked before asking the user). */
  delegateRefusal?: (call: ToolCall) => string | undefined;
  /** Called before each message sent to the assistant (each tool round). */
  onStep?: () => void;
};

/** Brief context-switch reminder sent when a shared web chat (e.g. ChatGPT Dot) changes ACP session/project. */
export function sessionSwitchNotice(sessionId: string, cwd: string): string {
  return `[dots-acp] Cambio de sesión (${sessionId.slice(0, 8)}): ahora trabajas en el proyecto ${cwd}. Ignora los mensajes y resultados de herramientas de otras sesiones anteriores.`;
}

/**
 * Ask the client to approve a tool call, honoring approvals already granted in this session.
 * "failed": the client did not take the request (e.g. T3 Code refuses permission requests outside a turn);
 * the user did not reject anything.
 */
async function approve(client: any, sessionId: string, s: Session, call: ToolCall, toolCallId: string, signal: AbortSignal): Promise<"allow" | "always" | "reject" | "failed"> {
  if (signal.aborted) return "reject";
  if (!needsPermission(call) || s.alwaysAllow.has(call.name)) return "allow";
  let onAbort: (() => void) | undefined;
  try {
    const req = client.request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, title: toolTitle(call), kind: toolKind(call), status: "pending", rawInput: call },
      options: [
        { optionId: "allow", name: "Permitir", kind: "allow_once" },
        { optionId: "always", name: `Permitir siempre ${call.name} en este chat`, kind: "allow_always" },
        { optionId: "reject", name: "Rechazar", kind: "reject_once" },
      ],
    }, { cancellationSignal: signal, stopWaitingOnCancel: true });
    const r: any = await Promise.race([
      req,
      new Promise((resolve) => {
        onAbort = () => resolve({ outcome: { outcome: "cancelled" } });
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (signal.aborted) return "reject";
    const id = r?.outcome?.outcome === "selected" ? r.outcome.optionId : "reject";
    return id === "allow" || id === "always" ? id : "reject";
  } catch (e: any) {
    if (signal.aborted) return "reject";
    log("permiso falló:", e?.message ?? e);
    return "failed";
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Relay tool updates and permission decisions while the Dot uses its native MCP connector. */
function startToolBridge(client: AgentContext, sessionId: string, s: Session, ipc: ToolSessionClient, signal: AbortSignal,
  execute?: (call: ToolCall, signal: AbortSignal) => Promise<string>) {
  const stop = new AbortController();
  const active = new Map<string, AbortController>();
  let lastCallAt: number | null = null;
  const update = (u: SessionUpdate) => {
    void client.notify("session/update", { sessionId, update: u }).catch((e) => {
      if (!signal.aborted) log("actualización MCP falló:", e?.message ?? e);
    });
  };

  async function decide(call: ToolCall, toolCallId: string, deadline: number, done: AbortSignal) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || stop.signal.aborted) return;
    const permissionSignal = AbortSignal.any([done, stop.signal, AbortSignal.timeout(remaining)]);
    try {
      const decision = await approve(client, sessionId, s, call, toolCallId, permissionSignal);
      if (permissionSignal.aborted) return;
      const accepted = await ipc.decide(toolCallId, decision === "allow" || decision === "always", stop.signal);
      if (accepted && decision === "always") s.alwaysAllow.add(call.name);
    } catch (e: any) {
      if (!permissionSignal.aborted) log("decisión MCP falló:", e?.message ?? e);
    }
  }

  function relay(events: ToolEvent[]) {
    for (const event of events) {
      const { toolCallId } = event;
      lastCallAt = Date.now();
      switch (event.type) {
        case "started": {
          const { call, permissionDeadline } = event;
          const done = new AbortController();
          active.set(toolCallId, done);
          update({ sessionUpdate: "tool_call", toolCallId, title: toolTitle(call), kind: toolKind(call), status: "pending", rawInput: call });
          if (permissionDeadline !== undefined) void decide(call, toolCallId, permissionDeadline, done.signal);
          break;
        }
        case "running":
          update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
          break;
        case "execute":
          // Delegate tools run here, where the ACP session lives; the daemon waits for /tools/result.
          // If the MCP request gives up first, a delegated task keeps running for delegate_status.
          void (async () => {
            let output: string;
            try { output = execute ? await execute(event.call, signal) : "error: delegate no está disponible en esta sesión"; }
            catch (e: any) { output = `error: ${e?.message ?? e}`; }
            try { await ipc.result(toolCallId, output, output.startsWith("error:"), stop.signal); }
            catch (e: any) { if (!stop.signal.aborted) log("resultado MCP falló:", e?.message ?? e); }
          })();
          break;
        case "finished":
          active.get(toolCallId)?.abort();
          active.delete(toolCallId);
          update({ sessionUpdate: "tool_call_update", toolCallId, status: event.failed ? "failed" : "completed",
            content: [{ type: "content", content: { type: "text", text: event.output } }] });
          break;
      }
    }
  }

  const polling = (async () => {
    while (!stop.signal.aborted) relay(await ipc.poll(stop.signal));
  })().catch((e) => {
    if (!stop.signal.aborted) {
      log("seguimiento MCP falló:", e?.message ?? e);
      void close();
    }
  });

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      signal.removeEventListener("abort", close);
      stop.abort();
      await polling;
      try { relay(await ipc.unregister()); }
      catch (e: any) { log("baja MCP falló:", e?.message ?? e); }
      for (const toolCallId of active.keys()) update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      active.clear();
    })();
  }
  async function activity(refresh = false): Promise<ToolActivity> {
    if (stop.signal.aborted) return { activeCalls: 0, lastCallAt };
    let daemon = ipc.activity;
    if (refresh) {
      try { daemon = await ipc.status(stop.signal); }
      catch {}
    }
    const activeCalls = Math.max(active.size, daemon.activeCalls);
    const latest = lastCallAt !== null && daemon.lastCallAt !== null
      ? Math.max(lastCallAt, daemon.lastCallAt)
      : (lastCallAt ?? daemon.lastCallAt);
    return { activeCalls, lastCallAt: latest };
  }

  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) void close();
  return { close, activity };
}

/** Sends the prompt, runs any ```tool``` blocks in the reply and feeds results back until the assistant stops. */
/** True if text still looks like a tool call block that parseToolCalls did not pick up. */
export function unexecutedToolCall(text: string): boolean {
  return /```tool\b/.test(text) || /^\s*\[?\s*\{\s*"name"\s*:/m.test(text);
}

export async function agentLoop(
  client: any,
  sessionId: string,
  s: Session,
  assistantId: string,
  text: string,
  turn: Turn,
  onChunk: (t: string) => void,
  signal: AbortSignal,
  opts?: AgentLoopOptions,
): Promise<"end_turn" | "cancelled"> {
  const update = (u: any) => void client.notify("session/update", { sessionId, update: u });
  const turnCwd = opts?.turnCwd ?? s.cwd;
  let msg = text;
  if (!s.primed.has(assistantId)) {
    msg = `${toolInstructions(turnCwd, opts?.team)}\n\n---\n\n${text}`;
  } else if (opts?.contextSwitched) {
    msg = `${sessionSwitchNotice(sessionId, turnCwd)}\n\n---\n\n${text}`;
  }
  let prevReply = "";
  for (let step = 0; ; step++) {
    if (signal.aborted) return "cancelled";
    let streamedReply = "";
    let finalReply: string | undefined;
    opts?.onStep?.();
    const streamProse = toolProseStream(onChunk);
    const reason = await turn(msg, (chunk) => {
      streamedReply += chunk;
      streamProse(chunk);
    }, {
      onFinalReply: (reply) => { finalReply = reply; },
    });
    if (step === 0 && (reason === "end_turn" || streamedReply.length > 0)) {
      s.primed.add(assistantId);
      opts?.onFirstStepSent?.();
    }
    if (reason === "cancelled" || signal.aborted) return "cancelled";
    streamProse("", true);
    const reply = finalReply ?? streamedReply;
    if (step > 0 && reply.trim() && reply.trim() === prevReply) {
      // The page handed back the previous message again (no new reply): don't re-run its tools.
      onChunk("\n\n[dots-acp] Error: el asistente no respondió a los resultados de las herramientas (se recibió de nuevo el mensaje anterior). Vuelve a intentarlo.");
      log("respuesta repetida tras enviar resultados de herramientas");
      return "end_turn";
    }
    prevReply = reply.trim();
    const { calls, errors } = parseToolCalls(reply);
    if (!calls.length && !errors.length) {
      if (step > 0 && unexecutedToolCall(reply)) {
        onChunk("\n\n[dots-acp] Error: el asistente no respondió a los resultados de las herramientas; " +
          "la última respuesta era una llamada a herramienta sin ejecutar. Vuelve a intentarlo.");
        log("respuesta final con llamada a herramienta sin ejecutar");
      }
      return reason;
    }
    if (step >= MAX_TOOL_STEPS) { onChunk(`\n\n[dots-acp] Límite de ${MAX_TOOL_STEPS} pasos con herramientas alcanzado.`); return "end_turn"; }
    const results: { call: ToolCall; output: string }[] = [];
    for (const call of calls) {
      if (signal.aborted) return "cancelled";
      const toolCallId = randomUUID();
      update({ sessionUpdate: "tool_call", toolCallId, title: toolTitle(call), kind: toolKind(call), status: "pending", rawInput: call });
      // A delegate call this session cannot make fails right away: no point asking the user first.
      const refused = isDelegateTool(call) && (typeof opts?.team !== "object" || opts?.delegateRefusal?.(call) !== undefined);
      const decision = refused ? "allow" : await approve(client, sessionId, s, call, toolCallId, signal);
      if (signal.aborted) { update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" }); return "cancelled"; }
      if (decision === "reject" || decision === "failed") {
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
        results.push({ call, output: decision === "reject" ? "rechazado por el usuario"
          : "error: no se pudo pedir permiso al usuario en T3 Code, así que no se ejecutó (no es un rechazo). Sigue con lo que no necesite permiso y explica en tu respuesta qué queda pendiente." });
        continue;
      }
      if (decision === "always") s.alwaysAllow.add(call.name);
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      const output = isDelegateTool(call)
        ? opts?.delegate ? await opts.delegate(call, signal) : `error: herramienta desconocida "${call.name}"`
        : await runTool(call, turnCwd, signal);
      log(`herramienta ${call.name}: ${output.length} caracteres`);
      update({ sessionUpdate: "tool_call_update", toolCallId, status: output.startsWith("error:") ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: output.slice(0, 4000) } }] });
      results.push({ call, output });
    }
    onChunk("\n\n");
    msg = formatResults(results, errors);
  }
}

const registering = new Set<Promise<ToolSessionClient | undefined>>();
const toolBridges = new Set<ReturnType<typeof startToolBridge>>();
/** MCP Events turns all go to the one Dot conversation: one at a time per process, like the shared browser tab. */
const mcpEventsLock = new KeyedLock();

type TurnHooks = {
  /** The turn got its web conversation; `shared` when other sessions write to it too. */
  onConversation?: (shared: boolean) => void;
  /** Called before each message sent to the assistant. */
  onStep?: () => void;
};

/** Public name of each assistant for "assistant" in delegate, whatever ids the client uses. */
const teamId = (a: (typeof ASSISTANTS)[number]) => (a.backend === "chatgpt" ? "friday" : "jarvis");
function teamInfo(s: Session, turnAssistant: string): TeamInfo | "delegated" {
  if ((s.depth ?? 0) >= MAX_DELEGATE_DEPTH) return "delegated";
  const self = assistant(turnAssistant);
  return {
    self: self.name, maxActive: MAX_ACTIVE_DELEGATIONS,
    // The Dot is one continuous conversation: a task for itself would only start after this turn.
    selfShared: self.backend === "chatgpt" || sharesConversation(self.backend),
    members: ASSISTANTS.map((a) => ({ id: teamId(a), name: a.name, site: a.backend === "chatgpt" ? "ChatGPT" : "Meta" })),
  };
}
/** Whether every session of backend `b` writes to one web conversation (known for sure only once a turn holds it). */
function sharesConversation(b: Backend): boolean {
  if (MCP && b === "chatgpt") return true;
  if (FAKE) return FAKE_SHARED.has(b);
  return !backend(b).supportsNewChat;
}
const sharedWaits = new Map<Backend, Map<Backend, number>>();

function enterSharedWait(s: Session, targetId: string) {
  if (!s.holding?.shared) return;
  const held = s.holding.backend;
  const target = assistant(targetId).backend;
  if (!sharesConversation(target)) return;

  const pending = [target];
  const visited = new Set<Backend>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === held) {
      return { error: "no puedes esperar este encargo: se formaría un ciclo de espera entre conversaciones compartidas." };
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const outgoing = sharedWaits.get(current);
    if (outgoing) pending.push(...outgoing.keys());
  }

  const outgoing = sharedWaits.get(held) ?? new Map<Backend, number>();
  sharedWaits.set(held, outgoing);
  outgoing.set(target, (outgoing.get(target) ?? 0) + 1);
  return {
    leave: () => {
      const remaining = outgoing.get(target)! - 1;
      if (remaining > 0) outgoing.set(target, remaining);
      else outgoing.delete(target);
      if (outgoing.size === 0) sharedWaits.delete(held);
    },
  };
}

const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
function resolveDelegateTarget(v: unknown) {
  if (typeof v !== "string" || !v.trim()) return;
  const key = v.trim().toLowerCase();
  const a = ASSISTANTS.find((x) => x.id === resolveId(key)) ?? ASSISTANTS.find((x) => squash(x.name) === squash(key));
  return a && { id: a.id, name: a.name };
}

/**
 * The ACP client as seen by a delegated task: its tool calls and permission requests go to the
 * delegating chat, titled with the assistant's name; its own text is collected, not streamed.
 */
function delegateClient(client: any, parentId: string, parent: Session, name: string) {
  const titled = (title: unknown) => `${name} › ${String(title ?? "")}`;
  return {
    notify(method: string, params: any): Promise<void> {
      const u = params?.update;
      if (method !== "session/update" || (u?.sessionUpdate !== "tool_call" && u?.sessionUpdate !== "tool_call_update")) return Promise.resolve();
      return client.notify(method, { ...params, sessionId: parentId, update: u.sessionUpdate === "tool_call" ? { ...u, title: titled(u.title) } : u });
    },
    async request(method: string, params: any, opts?: any) {
      const toolCall = params?.toolCall ? { ...params.toolCall, title: titled(params.toolCall.title) } : undefined;
      const signal: AbortSignal | undefined = opts?.cancellationSignal;
      for (;;) {
        const inTurn = parent.abort !== undefined;
        try {
          return await client.request(method, { ...params, sessionId: parentId, ...(toolCall ? { toolCall } : {}) }, opts);
        } catch (e) {
          // T3 Code refuses permission requests when the delegating chat has no turn running. The parent
          // turn normally waits for its tasks, so this is an edge case: wait for the chat's next turn
          // instead of failing the task's tool call.
          if (method !== "session/request_permission" || inTurn || !signal || signal.aborted) throw e;
          log(`permiso de ${name} sin turno activo en el chat que delegó; esperando a su siguiente turno`);
          if (!(await parentTurn(parent, signal))) throw e;
        }
      }
    },
  };
}

/** Resolves true once `s` has a turn running, false if `signal` aborts first. */
async function parentTurn(s: Session, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    if (s.abort) return true;
    await new Promise<void>((r) => {
      const t = setTimeout(done, 200);
      function done() { clearTimeout(t); signal.removeEventListener("abort", done); r(); }
      signal.addEventListener("abort", done, { once: true });
    });
  }
  return false;
}

/** Starts the internal session of a delegated task and returns the assistant's final answer. */
async function runDelegation(client: any, parentId: string, parent: Session, turnCwd: string, turnAssistant: string, d: Delegation, signal: AbortSignal, hooks: DelegateRunHooks) {
  const target = assistant(d.assistant);
  const childId = randomUUID();
  // Same folder; "allow always" answers given in the delegating chat apply to its tasks too.
  const child: Session = { ...newSession(target.id, turnCwd), alwaysAllow: parent.alwaysAllow, depth: (parent.depth ?? 0) + 1 };
  const from = assistant(turnAssistant).name;
  const prompt = `[dots-acp] Encargo ${d.id} de ${from}, desde otra conversación de T3 Code en el mismo proyecto. Hazlo de forma autónoma; el usuario ve tus acciones y da los permisos en T3 Code. Termina con un resumen breve de lo que hiciste y lo que queda pendiente.\n\n${d.task}`;
  log(`encargo ${d.id}: ${from} -> ${target.name} (sesión ${childId.slice(0, 8)})`);
  let all = "", last = "";
  try {
    const reason = await runAssistantTurn(delegateClient(client, parentId, parent, target.name), childId, child, prompt,
      (c) => { all += c; last += c; }, signal, { onConversation: hooks.started, onStep: () => { last = ""; } });
    return { reason, text: last.trim() || all.trim() };
  } finally {
    fakeScripts.delete(childId);
    if (!FAKE && !(MCP && target.backend === "chatgpt")) await backend(target.backend).releaseSession(childId).catch(() => {});
    log(`encargo ${d.id} terminado`);
  }
}

/**
 * Why session `s` cannot hand a task to `targetId`: it is the same assistant and its web conversation
 * is shared, so the task would only start once this turn ends (and could not run in parallel).
 */
function selfDelegationRefusal(s: Session, turnAssistant: string, targetId: string): string | undefined {
  const target = assistant(targetId);
  if (target.backend !== assistant(turnAssistant).backend) return;
  // Dot: always one conversation. Muse: shared unless this turn got a new chat of its own.
  const shared = target.backend === "chatgpt" || (s.holding ? s.holding.shared : sharesConversation(target.backend));
  if (!shared) return;
  const other = ASSISTANTS.find((a) => a.backend !== target.backend)!;
  return `no puedes delegarte a ti mismo: ${target.name} tiene una sola conversación web y este turno la está usando, así que el encargo no empezaría hasta que acabe tu turno y no avanzaría en paralelo. Hazlo tú mismo en este turno o encárgaselo a "${teamId(other)}" (${other.name}).`;
}

/** delegate / delegate_status for session `s`, or undefined when it cannot use them. */
function delegateTools(client: any, sessionId: string, s: Session, turnCwd: string, turnAssistant: string) {
  if (!TOOLS_ENABLED) return;
  return (call: ToolCall, signal: AbortSignal) => runDelegateTool(delegationHost(s), call, signal, {
    resolve: resolveDelegateTarget,
    choices: ASSISTANTS.map(teamId),
    blocksInline: (targetId) => selfDelegationRefusal(s, turnAssistant, targetId),
    enterWait: (targetId) => enterSharedWait(s, targetId),
    run: (d, signal, hooks) => runDelegation(client, sessionId, s, turnCwd, turnAssistant, d, signal, hooks),
  });
}

/** Rounds in which the assistant is sent the results of tasks it left running before it may end the turn. */
const MAX_SETTLE_ROUNDS = 4;

/**
 * One full turn of session `s` (prompt plus every tool round), for a client chat or a delegated task.
 * A chat's turn does not end while tasks it delegated are still running or their results never reached
 * the assistant: it waits for them (showing progress in the chat), outside the web conversation so a
 * task that needs it can run, and then sends the results back to the assistant to integrate and check.
 * This keeps the tasks' permission prompts inside a live turn of the client.
 */
async function runAssistantTurn(
  client: any,
  sessionId: string,
  s: Session,
  text: string,
  onChunk: (t: string) => void,
  signal: AbortSignal,
  hooks?: TurnHooks,
): Promise<"end_turn" | "cancelled"> {
  const turnCwd = s.cwd;
  const turnAssistant = s.assistant;
  const since = Date.now();
  let reason = await runAssistantTurnOnce(client, sessionId, s, turnCwd, turnAssistant, text, onChunk, signal, hooks);
  if ((s.depth ?? 0) >= MAX_DELEGATE_DEPTH) return reason;
  const host = delegationHost(s);
  for (let round = 0; reason === "end_turn"; round++) {
    const pending = unsettledDelegations(host, since);
    if (!pending.length) break;
    if (!(await waitForTasks(client, sessionId, pending, signal))) return "cancelled";
    const msg = finishedMessage(pending);
    if (round >= MAX_SETTLE_ROUNDS) {
      // The assistant keeps leaving tasks behind: show the results to the user instead of looping.
      onChunk(`\n\n${msg.replace("Integra, verifica (ejecuta tests) y termina el trabajo.", "")}`.trimEnd());
      break;
    }
    log(`turno con ${pending.length} encargo(s) sin recoger: se los devuelvo al asistente`);
    onChunk("\n\n");
    reason = await runAssistantTurnOnce(client, sessionId, s, turnCwd, turnAssistant, msg, onChunk, signal, hooks);
  }
  return reason;
}

/** Waits for `ds`, shown as one tool call in the chat. False if the turn was cancelled meanwhile. */
async function waitForTasks(client: any, sessionId: string, ds: Delegation[], signal: AbortSignal): Promise<boolean> {
  const toolCallId = randomUUID();
  const update = (u: any) => void client.notify("session/update", { sessionId, update: u }).catch(() => {});
  const content = () => [{ type: "content", content: { type: "text", text: progressLines(ds) } }];
  const running = ds.filter((d) => d.state === "queued" || d.state === "running");
  if (running.length) {
    log(`esperando ${running.length} encargo(s) antes de terminar el turno`);
    update({ sessionUpdate: "tool_call", toolCallId, title: `Esperando encargos: ${running.map((d) => `${d.id} → ${d.name}`).join(", ")}`,
      kind: "other", status: "in_progress", content: content() });
    await waitDelegations(running, signal, () => update({ sessionUpdate: "tool_call_update", toolCallId, content: content() }));
    update({ sessionUpdate: "tool_call_update", toolCallId, status: signal.aborted ? "failed" : "completed", content: content() });
  }
  return !signal.aborted;
}

/** One assistant turn: the prompt plus its tool rounds, holding the assistant's web conversation. */
async function runAssistantTurnOnce(
  client: any,
  sessionId: string,
  s: Session,
  turnCwd: string,
  turnAssistant: string,
  text: string,
  onChunk: (t: string) => void,
  signal: AbortSignal,
  hooks?: TurnHooks,
): Promise<"end_turn" | "cancelled"> {
  const assistantId = turnAssistant;
  const assistantBackend = assistant(assistantId).backend;
  const team = teamInfo(s, turnAssistant);
  const delegate = delegateTools(client, sessionId, s, turnCwd, turnAssistant);
  const hold = (shared: boolean) => {
    s.holding = { backend: assistantBackend, shared };
    hooks?.onConversation?.(shared);
  };
  const assistantTurn = async (turn: Turn, opts?: AgentLoopOptions) => {
    if (TOOLS_ENABLED && assistantBackend === "chatgpt" && MCP_TOOLS !== "0" && (!FAKE || MCP_TOOLS === "1")) {
      const pending = registerToolSession(sessionId, path.resolve(turnCwd), MCP_TOOLS === "1",
        (s.depth ?? 0) >= MAX_DELEGATE_DEPTH ? "nested" : true);
      registering.add(pending);
      let ipc: ToolSessionClient | undefined;
      try { ipc = await pending; }
      finally { registering.delete(pending); }
      if (ipc) {
        const bridge = startToolBridge(client, sessionId, s, ipc, signal, delegate);
        toolBridges.add(bridge);
        try {
          if (signal.aborted) return "cancelled";
          const names = PROJECT_TOOLS.map((tool) => tool.name).join(", ");
          const notice = opts?.contextSwitched ? `${sessionSwitchNotice(sessionId, turnCwd)}\n\n` : "";
          // Explain delegation once per chat; later turns just remind which tools exist.
          const teamNote = typeof team === "object"
            ? s.primed.has("delegate-guide") ? " Para repartir trabajo con el otro asistente o pedirle una revisión tienes delegate y delegate_status; recoge sus resultados (wait: true) antes de tu respuesta final y no termines con encargos en cola." : `\n\n${delegateGuide(team)}`
            : " Estás haciendo un encargo de otro asistente: no uses delegate y termina con un resumen de lo que hiciste y lo que queda pendiente.";
          s.primed.delete(assistantId);
          hooks?.onStep?.();
          const useEventToken = MCP && assistantBackend === "chatgpt";
          const tokenHint = useEventToken
            ? "el campo data.toolToken de este evento"
            : `toolToken=${ipc.toolToken}`;
          const reason = await turn(
            `${notice}[dots-acp] Usa las herramientas MCP de dots-acp (${names}) con ${tokenHint} en cada llamada de este turno.${teamNote}\n\n${text}`,
            onChunk,
            useEventToken ? { toolActivity: bridge.activity, toolToken: ipc.toolToken } : { toolActivity: bridge.activity },
          );
          if (reason === "end_turn") {
            opts?.onFirstStepSent?.();
            if (typeof team === "object") s.primed.add("delegate-guide");
          }
          return reason;
        } finally {
          await bridge.close();
          toolBridges.delete(bridge);
        }
      }
    }
    if (!TOOLS_ENABLED || (FAKE && !FAKE_AGENT)) {
      hooks?.onStep?.();
      return turn(text, onChunk);
    }
    return agentLoop(client, sessionId, s, assistantId, text, turn, onChunk, signal, {
      ...opts, turnCwd, team, delegate, onStep: hooks?.onStep,
      delegateRefusal: (call) => {
        if (call.name !== "delegate") return;
        const target = resolveDelegateTarget(call.assistant);
        return target && selfDelegationRefusal(s, turnAssistant, target.id);
      },
    });
  };
  try {
    if (MCP && assistantBackend === "chatgpt") {
      // Signed MCP Events: the Dot answers through t3_reply and needs the session registered for tools too.
      return (await mcpEventsLock.withLock("chatgpt", signal, () => {
        hold(true);
        return assistantTurn((t, cb, sendOpts) => mcpTurn(sessionId, t, cb, signal, sendOpts?.toolToken));
      })) ?? "cancelled";
    }
    if (FAKE) {
      const shared = FAKE_SHARED.has(assistantBackend);
      return (await fakeLock.withLock(shared ? `shared:${assistantBackend}` : `session:${sessionId}`, signal, () => {
        hold(shared);
        return assistantTurn((t, cb, sendOpts) => fakeTurn(FAKE_AGENT ? fakeScriptReply(sessionId, t) : t, cb, signal, sendOpts));
      })) ?? "cancelled";
    }
    const b = backend(assistantBackend);
    return await b.runTurn(sessionId, signal, async (conv) => {
      hold(!conv.isolated);
      const turn: Turn = (t, cb, sendOpts) => conv.send(t, cb, signal, sendOpts);
      const contextSwitched = !conv.isolated && b.didSessionSwitch(sessionId, turnCwd);
      return assistantTurn(turn, {
        contextSwitched,
        onFirstStepSent: () => {
          if (!conv.isolated) b.recordSharedSession(sessionId, turnCwd);
        },
      });
    });
  } finally {
    s.holding = undefined;
  }
}

function selectModel(sessionId: string, value: unknown): Session | undefined {
  const s = sessions.get(sessionId);
  const model = ASSISTANTS.find((a) => a.id === resolveId(value));
  if (s && model) {
    s.assistant = model.id;
    log(`sesión ${sessionId.slice(0, 8)} -> ${model.name}`);
    if (!MCP && !FAKE) backend(model.backend).prewarm().catch((e) => log("precarga falló:", e?.message ?? e));
  }
  return s;
}

/**
 * Graceful stop: new prompts are refused at once, in-flight turns get `timeoutMs` to finish,
 * then they are cancelled (and given a short grace to report "cancelled") before `close` runs.
 */
export async function drainTurns(
  busy: () => Promise<unknown>[],
  cancelTurns: () => void,
  close: () => void,
  timeoutMs: number,
  deps: { sleep?: (ms: number) => Promise<unknown>; graceMs?: number } = {},
): Promise<boolean> {
  const finished = await drainWithTimeout(busy(), timeoutMs, deps);
  if (!finished) {
    log(`apagado: turnos en curso sin terminar tras ${timeoutMs} ms; se cancelan.`);
    cancelTurns();
    await drainWithTimeout(busy(), deps.graceMs ?? 2_000, deps);
  }
  close();
  return finished;
}

export async function runAgent(shutdown = new AbortController().signal) {
  // Turns are cancelled by this (after the drain timeout), not directly by the shutdown signal.
  const turnStop = new AbortController();
  const app = agent({ name: "dots-acp" })
    .onRequest("initialize", () => {
      // Prewarm the browser safely so the first prompt doesn't pay for launch latency.
      if (!MCP && !FAKE) backend(BACKEND).prewarm().catch((e) => log("precarga falló:", e?.message ?? e));
      return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: {} },
      agentInfo: { name: "dots-acp", title: `${ASSISTANTS.map((a) => a.name).join(" / ")}${DOTS_NAME ? ` (${DOTS_NAME})` : ""}${MCP ? " via MCP Events" : ""}`, version: "0.1.0" },
      authMethods: [],
      };
    })
    .onRequest("authenticate", () => ({}))
    .onRequest("session/new", async ({ params, client }: any) => ({ sessionId: openSession(client, randomUUID(), params?.cwd), configOptions: modelConfig(DEFAULT_ASSISTANT), models: modelState(DEFAULT_ASSISTANT) }))
    // Restores the session metadata; per-session web chats reopen their saved URL on the next prompt.
    .onRequest("session/load", async ({ params, client }: any) => { openSession(client, params.sessionId, params.cwd); const cur = sessions.get(params.sessionId)!.assistant; return { configOptions: modelConfig(cur), models: modelState(cur) }; })
    .onRequest("session/resume", async ({ params, client }: any) => { openSession(client, params.sessionId, params.cwd); const cur = sessions.get(params.sessionId)!.assistant; return { configOptions: modelConfig(cur), models: modelState(cur) }; })
    .onRequest("session/prompt", async ({ params, client, signal: requestSignal }) => {
      const { sessionId } = params;
      const s = sessions.get(sessionId);
      if (!s) throw RequestError.invalidParams?.(undefined, "unknown session") ?? new Error("unknown session");
      const rawText = params.prompt
        .map((b: any) => (b.type === "text" ? b.text : b.type === "resource_link" ? b.uri : ""))
        .filter(Boolean).join("\n\n");
      const text = toDotText(rawText);
      // DOTS_DEBUG=1: keep the last raw prompt (0600) for debugging what the client actually sends.
      if (DEBUG) try {
        ensurePrivateDir(DATA_DIR);
        writePrivateFile(nodePath.join(DATA_DIR, "last-prompt.txt"), JSON.stringify(params.prompt, null, 1));
      } catch {}
      log(`prompt: ${rawText.length} caracteres recibidos -> ${text.length} enviados${DEBUG ? `: ${preview(text)}` : ""}`);
      const run = s.busy.then(async () => { try {
        if (requestSignal.aborted || shutdown.aborted) return { stopReason: "cancelled" as const };
        s.abort = new AbortController();
        const onChunk = (chunk: string) => {
          void client.notify("session/update", {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
          });
        };
        const signal = AbortSignal.any([s.abort.signal, requestSignal, turnStop.signal]);
        // Cancelling this chat also cancels the tasks it delegated, waited for or not.
        const cancelChildren = () => cancelDelegations(delegationHost(s));
        signal.addEventListener("abort", cancelChildren, { once: true });
        let reason: "end_turn" | "cancelled";
        try { reason = await runAssistantTurn(client, sessionId, s, text, onChunk, signal); }
        finally { signal.removeEventListener("abort", cancelChildren); }
        s.abort = undefined;
        return { stopReason: reason };
      } catch (e: any) { s.abort = undefined; log("turno falló:", e?.message ?? e); throw e; }
      });
      s.busy = run.catch(() => {});
      return run;
    })
    // Picking Dot or Muse in the client switches which web assistant this session talks to.
    .onRequest("session/set_config_option", async ({ params }: any) => {
      const s = params.configId === "model" ? selectModel(params.sessionId, params.value) : sessions.get(params.sessionId);
      return { configOptions: modelConfig(s?.assistant ?? DEFAULT_ASSISTANT) };
    })
    // Older clients still use the unstable model picker method.
    .onRequest("session/set_model", (params) => {
      if (!params || typeof params !== "object" || !("sessionId" in params) || !("modelId" in params) ||
        typeof params.sessionId !== "string" || typeof params.modelId !== "string") {
        throw RequestError.invalidParams();
      }
      return { sessionId: params.sessionId, modelId: params.modelId };
    }, ({ params }) => {
      selectModel(params.sessionId, params.modelId);
      return {};
    })
    .onNotification("session/cancel", async ({ params }) => {
      const s = sessions.get(params.sessionId);
      s?.abort?.abort();
      if (s) cancelDelegations(delegationHost(s));
    });

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(tapStdin()) as unknown as ReadableStream<Uint8Array>,
  );
  const conn = app.connect(stream);
  const stop = () => {
    log(`apagando agente ACP (hasta ${SHUTDOWN_TIMEOUT_MS} ms para turnos en curso)…`);
    void drainTurns(
      () => [...sessions.values()].map((s) => s.busy),
      () => turnStop.abort(),
      () => conn.close(),
      SHUTDOWN_TIMEOUT_MS,
    );
  };
  shutdown.addEventListener("abort", stop, { once: true });
  if (shutdown.aborted) stop();
  log("ACP listo (stdio)");
  await conn.closed;
  shutdown.removeEventListener("abort", stop);
  const children = [...sessions.values()].flatMap((s) => [...(s.delegations?.values() ?? [])]);
  for (const s of sessions.values()) cancelDelegations(delegationHost(s));
  await Promise.race([Promise.allSettled(children.map((d) => d.done)), new Promise((r) => setTimeout(r, 5000).unref())]);
  await Promise.allSettled(registering);
  await Promise.all([...toolBridges].map((bridge) => bridge.close()));
  await closeContext();
}
