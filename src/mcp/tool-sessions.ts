import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeEqual } from "../secure.js";
import { isDelegateTool, needsPermission, runTool, TOOL_PROCESS_GRACE_MS, type ToolCall } from "../tools.js";

const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_QUEUED_EVENTS = 48;
export const TOOL_POLL_MS = 15_000;
const POLL_GRACE_MS = 5_000;
const LEASE_MS = 2 * TOOL_POLL_MS + POLL_GRACE_MS;

type Field = { type: "string"; description?: string } | { type: "integer"; minimum: number } | { type: "boolean"; description?: string }
  | { type: "array"; items: { type: "string" } };
const string: Field = { type: "string" };
const line: Field = { type: "integer", minimum: 1 };

function tool(name: string, description: string, properties: Record<string, Field>, required: string[] = []) {
  return { name, description, inputSchema: {
    type: "object", properties: { toolToken: string, ...properties },
    required: ["toolToken", ...required], additionalProperties: false,
  } };
}

export const PROJECT_TOOLS = [
  tool("list_dir", "List a directory in the project (defaults to the project root).", { path: string }),
  tool("read_file", "Read a project file, optionally starting at a 1-based line and limiting the number of lines.",
    { path: string, offset: line, limit: line }, ["path"]),
  tool("search", "Search project files with a regular expression.", { pattern: string, path: string }, ["pattern"]),
  tool("write_file", "Create or overwrite a project file with the given content.", { path: string, content: string }, ["path", "content"]),
  tool("edit_file", "Replace an exact fragment that occurs once in a project file.", { path: string, old: string, new: string }, ["path", "old", "new"]),
  tool("run", "Run a shell command in the project's working directory.", { command: string }, ["command"]),
  tool("gh", "Run GitHub CLI in the project's working directory with the given argument list.",
    { args: { type: "array", items: string } }, ["args"]),
];

/**
 * Handing work to another assistant. The daemon only relays these: the ACP process of the session
 * (the one that knows how to start an internal session) runs them and posts the result back.
 */
export const DELEGATE_TOOLS = [
  tool("delegate",
    "Hand a subtask to the other assistant (\"friday\" = ChatGPT, \"jarvis\" = Meta). " +
    "It works in this same project folder with the same tools, and its actions and permission prompts show up in the user's T3 Code chat. " +
    "Use it to split work with your teammate while you do your part (e.g. jarvis writes the API while you write the models) or to ask it for a review. " +
    "Do not delegate to yourself when your web conversation is shared (ChatGPT Dot always is): it is refused, do that part yourself. " +
    "Write a self-contained task: the assistant does not see this conversation. With wait=true (default) you get its final answer; " +
    "with wait=false keep working and collect the result with delegate_status wait=true before your final answer. " +
    "Never end your turn saying tasks are queued: the turn does not close while tasks run, dots-acp waits for them and sends you their results to integrate, test and finish. " +
    "Only a couple of tasks may run at once (2 by default); a delegated assistant cannot delegate.",
    {
      assistant: { type: "string", description: "\"friday\" or \"jarvis\"" },
      task: { type: "string", description: "Self-contained instructions: what to do, which files, how to check it." },
      wait: { type: "boolean", description: "Wait for the final answer (default true). false returns an id for delegate_status." },
    },
    ["assistant", "task"]),
  tool("delegate_status",
    "Status or result of a task started with delegate wait=false. Without id, lists this chat's tasks. wait=true blocks until it finishes; collect every result this way before your final answer.",
    { id: string, wait: { type: "boolean" } }),
];

function validField(field: Field, value: unknown): boolean {
  switch (field.type) {
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) && value >= field.minimum;
    case "array": return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SESSION_ID_LENGTH && value.trim().length > 0;
}

export function validToolToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32}$/.test(value);
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };
function result(text: string, failed = false): ToolResult {
  return { content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) };
}

export type DelegateMode = "yes" | "nested" | "no";
export type ToolCredentials = { registrationId: string; toolToken: string };
export type ToolRegistration = { sessionId: string; registrationId: string };
export type ToolActivity = { activeCalls: number; lastCallAt: number | null };
type PermissionOutcome = "allowed" | "denied" | "expired" | "cancelled";

export type ToolEvent =
  | { type: "started"; toolCallId: string; call: ToolCall; permissionDeadline?: number }
  | { type: "running"; toolCallId: string }
  /** Run this call in the ACP process (delegate tools) and post the result to /tools/result. */
  | { type: "execute"; toolCallId: string; call: ToolCall }
  | { type: "finished"; toolCallId: string; failed: boolean; output: string };
export type ToolEvents = { cursor: number; events: ToolEvent[]; activity: ToolActivity };

type ToolSession = ToolCredentials & {
  cwd: string;
  abort: AbortController;
  active: Set<string>;
  lastCallAt: number | null;
  permissions: Map<string, (allowed: boolean) => boolean>;
  /** Whether the ACP process runs delegate tools for this session ("nested": a delegated task, which cannot delegate). */
  delegate: DelegateMode;
  results: Map<string, (output: string, failed: boolean) => boolean>;
  events: ToolEvent[];
  cursor: number;
  pollFreshUntil: number;
  wake?: () => void;
  lease?: NodeJS.Timeout;
};

export class ToolSessions {
  private readonly sessions = new Map<string, ToolSession>();
  private readonly calls = new Set<Promise<ToolResult>>();
  private readonly pendingKills = new Set<() => void>();
  private closing?: Promise<void>;

  constructor(private permissionTimeoutMs: number) {}

  register(sessionId: unknown, cwd: unknown, delegate: unknown = false): ToolCredentials | { error: string } {
    if (this.closing) return { error: "El daemon MCP se está cerrando." };
    if (!validSessionId(sessionId) || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
      return { error: "Se requieren un sessionId válido y un cwd absoluto." };
    }
    const previous = this.sessions.get(sessionId);
    if (previous && Date.now() < previous.pollFreshUntil) {
      return { error: "Sesión en uso: otro agente ACP mantiene activo el registro." };
    }
    let realCwd: string;
    try {
      realCwd = fs.realpathSync(cwd);
      if (!fs.statSync(realCwd).isDirectory()) return { error: "El cwd no es un directorio." };
    } catch { return { error: "No se puede acceder al cwd de la sesión." }; }
    const registrationId = randomUUID();
    const toolToken = randomBytes(24).toString("base64url");
    const session: ToolSession = { registrationId, toolToken, cwd: realCwd, abort: new AbortController(),
      active: new Set(), lastCallAt: null, permissions: new Map(), delegate: delegate === true ? "yes" : delegate === "nested" ? "nested" : "no", results: new Map(),
      events: [], cursor: 0,
      pollFreshUntil: Date.now() + POLL_GRACE_MS };
    if (previous) this.remove(sessionId, previous);
    this.sessions.set(sessionId, session);
    this.renew(sessionId, session);
    return { registrationId, toolToken };
  }

  private renew(sessionId: string, session: ToolSession) {
    clearTimeout(session.lease);
    session.lease = setTimeout(() => this.remove(sessionId, session), LEASE_MS).unref();
  }

  private remove(sessionId: string, session: ToolSession) {
    if (this.sessions.get(sessionId) !== session) return;
    this.sessions.delete(sessionId);
    clearTimeout(session.lease);
    session.abort.abort();
    for (const id of session.active) this.finish(session, id, "La sesión ACP terminó o se canceló.", true);
    session.wake?.();
  }

  close(): Promise<void> {
    return this.closing ??= this.drain();
  }

  private async drain() {
    for (const [id, session] of this.sessions) this.remove(id, session);
    if (this.calls.size) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, TOOL_PROCESS_GRACE_MS); });
      await Promise.race([Promise.allSettled(this.calls), deadline]);
      clearTimeout(timer);
    }
    // These can outlive their calls, so sweep even if there were no calls left to await.
    for (const forceKill of this.pendingKills) forceKill();
  }

  private get(registration: ToolRegistration): ToolSession | undefined {
    const session = this.sessions.get(registration.sessionId);
    return session && session.registrationId === registration.registrationId ? session : undefined;
  }

  private findByToolToken(toolToken: string): ToolSession | undefined {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (now < session.pollFreshUntil && safeEqual(toolToken, session.toolToken)) return session;
    }
  }

  private acknowledge(session: ToolSession, cursor: number): boolean {
    if (!Number.isSafeInteger(cursor)) return false;
    const count = cursor - session.cursor;
    if (count < 0 || count > session.events.length) return false;
    session.events.splice(0, count);
    session.cursor = cursor;
    return true;
  }

  private snapshotActivity(session: ToolSession): ToolActivity {
    return { activeCalls: session.active.size, lastCallAt: session.lastCallAt };
  }

  private events(session: ToolSession): ToolEvents {
    return {
      cursor: session.cursor + session.events.length,
      events: session.events.slice(),
      activity: this.snapshotActivity(session),
    };
  }

  activity(registration: ToolRegistration): ToolActivity | undefined {
    const session = this.get(registration);
    return session && this.snapshotActivity(session);
  }

  async poll(registration: ToolRegistration, cursor: number, signal: AbortSignal): Promise<ToolEvents | undefined> {
    const session = this.get(registration);
    if (!session || session.wake || signal.aborted || !this.acknowledge(session, cursor)) return;
    this.renew(registration.sessionId, session);
    if (!session.events.length) {
      session.pollFreshUntil = Date.now() + TOOL_POLL_MS + POLL_GRACE_MS;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(wake, TOOL_POLL_MS);
        function wake() {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        }
        session.wake = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
      session.wake = undefined;
    }
    // A disconnected poll may belong to a dead ACP process. A successful poll gets time to reconnect.
    session.pollFreshUntil = signal.aborted ? 0 : Date.now() + POLL_GRACE_MS;
    return this.events(session);
  }

  unregister(registration: ToolRegistration, cursor: number): ToolEvents | undefined {
    const session = this.get(registration);
    if (!session || !this.acknowledge(session, cursor)) return;
    this.remove(registration.sessionId, session);
    return this.events(session);
  }

  decide(registration: ToolRegistration, toolCallId: string, allowed: boolean): boolean {
    const resolve = this.get(registration)?.permissions.get(toolCallId);
    return resolve?.(allowed === true) ?? false;
  }

  /** The ACP process posts the output of an "execute" event. */
  complete(registration: ToolRegistration, toolCallId: string, output: unknown, failed: unknown): boolean {
    const resolve = this.get(registration)?.results.get(toolCallId);
    return resolve?.(String(output ?? ""), failed === true) ?? false;
  }

  private runInAgent(session: ToolSession, toolCallId: string, call: ToolCall, signal: AbortSignal): Promise<{ output: string; failed: boolean }> {
    return new Promise((resolve) => {
      const onAbort = () => done("Llamada MCP cancelada.", true);
      function done(output: string, failed: boolean) {
        signal.removeEventListener("abort", onAbort);
        session.results.delete(toolCallId);
        resolve({ output, failed });
        return true;
      }
      session.results.set(toolCallId, done);
      signal.addEventListener("abort", onAbort, { once: true });
      this.emit(session, { type: "execute", toolCallId, call });
    });
  }

  private emit(session: ToolSession, event: ToolEvent) {
    session.events.push(event);
    session.wake?.();
  }

  private finish(session: ToolSession, toolCallId: string, output: string, failed: boolean) {
    if (session.active.delete(toolCallId)) {
      session.lastCallAt = Date.now();
      this.emit(session, { type: "finished", toolCallId, failed, output: output.slice(0, 4000) });
    }
  }

  private ask(session: ToolSession, id: string, signal: AbortSignal, deadline: number): Promise<PermissionOutcome> {
    return new Promise((resolve) => {
      const onAbort = () => done("cancelled");
      const timer = setTimeout(() => done("expired"), Math.max(0, deadline - Date.now()));
      function done(outcome: PermissionOutcome) {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        session.permissions.delete(id);
        resolve(outcome);
      }
      session.permissions.set(id, (allowed) => {
        if (signal.aborted) {
          done("cancelled");
          return false;
        }
        if (Date.now() >= deadline) {
          done("expired");
          return false;
        }
        done(allowed ? "allowed" : "denied");
        return true;
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async call(name: string, args: unknown, requestSignal?: AbortSignal): Promise<ToolResult> {
    const schema = [...PROJECT_TOOLS, ...DELEGATE_TOOLS].find((entry) => entry.name === name)?.inputSchema;
    if (!schema) return result(`Herramienta MCP desconocida: ${name}.`, true);
    if (!args || typeof args !== "object" || Array.isArray(args)) return result("Se requieren argumentos MCP como objeto con toolToken.", true);
    if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGUMENT_BYTES) return result(`Los argumentos MCP superan ${MAX_ARGUMENT_BYTES} bytes.`, true);
    const { toolToken, ...input } = args as Record<string, unknown>;
    const session = validToolToken(toolToken) ? this.findByToolToken(toolToken) : undefined;
    if (!session) return result("toolToken no válido o caducado. Usa el toolToken indicado en el turno actual de T3 Code.", true);
    const fields: Record<string, Field> = schema.properties;
    if (schema.required.some((key) => !Object.hasOwn(args, key)) ||
      Object.entries(input).some(([key, value]) => !Object.hasOwn(fields, key) || !validField(fields[key], value))) {
      return result(`Argumentos no válidos para ${name}. Consulta su esquema en tools/list.`, true);
    }
    if (isDelegateTool({ name }) && session.delegate !== "yes") {
      return result(session.delegate === "nested"
        ? "Estás haciendo un encargo de otro asistente y un encargado no puede delegar (profundidad máxima 1). Hazlo tú o explica en tu respuesta qué falta."
        : "delegate no está disponible en esta sesión (actualiza dots-acp).", true);
    }
    // Each active call may still queue running, execute and finished; this one adds started too.
    if (session.events.length + session.active.size * 3 + 4 > MAX_QUEUED_EVENTS) return result("Hay demasiadas llamadas MCP pendientes en esta sesión.", true);
    const signal = requestSignal ? AbortSignal.any([requestSignal, session.abort.signal]) : session.abort.signal;
    if (signal.aborted) return result("Llamada MCP cancelada.", true);
    const execution = this.execute(session, { ...input, name }, signal);
    this.calls.add(execution);
    try { return await execution; }
    finally { this.calls.delete(execution); }
  }

  private async execute(session: ToolSession, call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    const toolCallId = randomUUID();
    const permissionDeadline = needsPermission(call) ? Date.now() + this.permissionTimeoutMs : undefined;
    session.active.add(toolCallId);
    session.lastCallAt = Date.now();
    this.emit(session, { type: "started", toolCallId, call, permissionDeadline });
    const permission = permissionDeadline === undefined ? "allowed" : await this.ask(session, toolCallId, signal, permissionDeadline);
    if (permission !== "allowed" || signal.aborted) {
      const output = signal.aborted || permission === "cancelled" ? "Llamada MCP cancelada." : permission === "expired"
        ? "Permiso rechazado por tiempo de espera agotado." : "Permiso rechazado en T3 Code.";
      this.finish(session, toolCallId, output, true);
      return result(output, true);
    }
    session.lastCallAt = Date.now();
    this.emit(session, { type: "running", toolCallId });
    let output: string, failed: boolean;
    if (isDelegateTool(call)) ({ output, failed } = await this.runInAgent(session, toolCallId, call, signal));
    else {
      output = await runTool(call, session.cwd, signal, this.pendingKills);
      failed = output.startsWith("error:");
    }
    failed ||= signal.aborted;
    this.finish(session, toolCallId, output, failed);
    return result(output, failed);
  }
}
