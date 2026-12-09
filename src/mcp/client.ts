import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../paths.js";
import { log } from "../log.js";
import { IPC_PORT, loadOrCreateIpcToken } from "./daemon.js";
import { TOOL_POLL_MS, validToolToken, type ToolActivity, type ToolCredentials, type ToolEvent, type ToolEvents, type ToolRegistration } from "./tool-sessions.js";

const IPC_TIMEOUT_MS = 2000;

async function postIpc<T>(token: string, route: string, body: object, signal: AbortSignal, port = IPC_PORT): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${port}/tools/${route}`, {
    method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => undefined);
    throw new Error(body?.error ?? `IPC ${route}: HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export class ToolSessionClient {
  private cursor = 0;
  private lastActivity: ToolActivity = { activeCalls: 0, lastCallAt: null };

  constructor(
    private token: string,
    private registration: ToolRegistration,
    readonly toolToken: string,
    private ipcPort = IPC_PORT,
  ) {}

  get activity(): ToolActivity {
    return { ...this.lastActivity };
  }

  private recordActivity(activity?: ToolActivity) {
    if (activity) this.lastActivity = { activeCalls: activity.activeCalls, lastCallAt: activity.lastCallAt };
  }

  async poll(signal: AbortSignal): Promise<ToolEvent[]> {
    const timeout = AbortSignal.timeout(TOOL_POLL_MS + IPC_TIMEOUT_MS);
    const batch = await postIpc<ToolEvents>(this.token, "poll", { ...this.registration, cursor: this.cursor }, AbortSignal.any([signal, timeout]), this.ipcPort);
    this.cursor = batch.cursor;
    this.recordActivity(batch.activity);
    return batch.events;
  }

  async status(signal?: AbortSignal): Promise<ToolActivity> {
    const timeout = AbortSignal.timeout(IPC_TIMEOUT_MS);
    const activity = await postIpc<ToolActivity>(
      this.token,
      "status",
      this.registration,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      this.ipcPort,
    );
    this.recordActivity(activity);
    return this.activity;
  }

  async decide(toolCallId: string, allowed: boolean, signal: AbortSignal): Promise<boolean> {
    const deadline = AbortSignal.timeout(IPC_TIMEOUT_MS);
    const response = await postIpc<{ accepted: boolean }>(this.token, "decision", { ...this.registration, toolCallId, allowed }, AbortSignal.any([signal, deadline]), this.ipcPort);
    return response.accepted;
  }

  /** Posts the output of an "execute" event (a delegate tool run by this process). */
  async result(toolCallId: string, output: string, failed: boolean, signal: AbortSignal): Promise<boolean> {
    const deadline = AbortSignal.timeout(IPC_TIMEOUT_MS);
    const response = await postIpc<{ accepted: boolean }>(this.token, "result", { ...this.registration, toolCallId, output, failed }, AbortSignal.any([signal, deadline]), this.ipcPort);
    return response.accepted;
  }

  async unregister(): Promise<ToolEvent[]> {
    const batch = await postIpc<ToolEvents>(this.token, "unregister", { ...this.registration, cursor: this.cursor }, AbortSignal.timeout(IPC_TIMEOUT_MS), this.ipcPort);
    this.recordActivity(batch.activity);
    return batch.events;
  }
}

/** Probe using an existing credential, so seeing whether a daemon is running never creates a token. */
export async function registerToolSession(sessionId: string, cwd: string, required: boolean, delegate: boolean | "nested" = false): Promise<ToolSessionClient | undefined> {
  let token = process.env.DOTS_IPC_TOKEN;
  if (!token) {
    try { token = readFileSync(join(CONFIG_DIR, "ipc-token"), "utf8").trim(); } catch {}
  }
  try {
    if (!token) throw new Error("Falta el token IPC. Arranca ‘dots-acp serve’ y comparte su carpeta de configuración o DOTS_IPC_TOKEN.");
    const { registrationId, toolToken } = await postIpc<ToolCredentials>(token, "register", { sessionId, cwd, delegate }, AbortSignal.timeout(IPC_TIMEOUT_MS));
    if (typeof registrationId !== "string" || !validToolToken(toolToken)) {
      throw new Error("Respuesta de registro IPC no válida. Comprueba que el agente y el daemon tienen la misma versión.");
    }
    return new ToolSessionClient(token, { sessionId, registrationId }, toolToken);
  } catch (e) {
    let reason = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && e.cause instanceof Error) reason += ` (${e.cause.message})`;
    if (required) throw new Error(`No se pudo registrar la sesión para herramientas MCP. ${reason}`, { cause: e });
    log("Se usarán herramientas por texto porque falló el registro MCP:", reason);
  }
}

/** Ask the daemon to deliver a prompt and yield reply chunks until done. */
export async function* promptViaDaemon(
  sessionId: string,
  turnId: string,
  text: string,
  signal: AbortSignal,
  port = IPC_PORT,
  token = loadOrCreateIpcToken(),
  toolToken?: string,
): AsyncGenerator<{ text: string; done: boolean }> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/prompt`, {
      method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId, turnId, text, ...(toolToken ? { toolToken } : {}) }),
    });
  } catch (e: any) {
    if (signal.aborted) return;
    throw new Error(`No se puede contactar con el daemon (¿está corriendo 'dots-acp serve'?): ${e?.message ?? e}`, { cause: e });
  }
  if (res.status === 401) throw new Error(`El daemon rechazó el token IPC (${join(CONFIG_DIR, "ipc-token")} o DOTS_IPC_TOKEN).`);
  if (!res.ok || !res.body) throw new Error(`daemon respondió ${res.status}`);
  const dec = new TextDecoder(); let buf = "";
  try {
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.error) throw new Error(m.error);
        yield m;
        if (m.done) return;
      }
    }
  } catch (e: any) { if (signal.aborted) return; throw e; }
  if (!signal.aborted) throw new Error("El daemon cerró el flujo de respuesta antes de finalizar el turno.");
}
