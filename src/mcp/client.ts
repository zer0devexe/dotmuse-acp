import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../paths.js";
import { IPC_PORT, loadOrCreateIpcToken } from "./daemon.js";
import { TOOL_POLL_MS, type ToolEvent, type ToolEvents, type ToolRegistration } from "./tool-sessions.js";

const IPC_TIMEOUT_MS = 2000;

async function postIpc<T>(token: string, route: string, body: object, signal: AbortSignal): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${IPC_PORT}/tools/${route}`, {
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

  constructor(private token: string, private registration: ToolRegistration) {}

  async poll(signal: AbortSignal): Promise<ToolEvent[]> {
    const timeout = AbortSignal.timeout(TOOL_POLL_MS + IPC_TIMEOUT_MS);
    const batch = await postIpc<ToolEvents>(this.token, "poll", { ...this.registration, cursor: this.cursor }, AbortSignal.any([signal, timeout]));
    this.cursor = batch.cursor;
    return batch.events;
  }

  async decide(toolCallId: string, allowed: boolean, signal: AbortSignal): Promise<boolean> {
    const deadline = AbortSignal.timeout(IPC_TIMEOUT_MS);
    const response = await postIpc<{ accepted: boolean }>(this.token, "decision", { ...this.registration, toolCallId, allowed }, AbortSignal.any([signal, deadline]));
    return response.accepted;
  }

  async unregister(): Promise<ToolEvent[]> {
    const batch = await postIpc<ToolEvents>(this.token, "unregister", { ...this.registration, cursor: this.cursor }, AbortSignal.timeout(IPC_TIMEOUT_MS));
    return batch.events;
  }
}

/** Probe using an existing credential, so seeing whether a daemon is running never creates a token. */
export async function registerToolSession(sessionId: string, cwd: string, required: boolean): Promise<ToolSessionClient | undefined> {
  let token = process.env.DOTS_IPC_TOKEN;
  if (!token) {
    try { token = readFileSync(join(CONFIG_DIR, "ipc-token"), "utf8").trim(); } catch {}
  }
  if (!token && !required) return;
  if (!token) throw new Error("Falta el token IPC. Arranca ‘dots-acp serve’ y comparte su carpeta de configuración o DOTS_IPC_TOKEN.");
  try {
    const { registrationId } = await postIpc<{ registrationId: string }>(token, "register", { sessionId, cwd }, AbortSignal.timeout(IPC_TIMEOUT_MS));
    if (typeof registrationId !== "string") throw new Error("Respuesta de registro IPC no válida.");
    return new ToolSessionClient(token, { sessionId, registrationId });
  } catch (e: any) {
    if (required) throw new Error(`No se pudo registrar la sesión para herramientas MCP. Comprueba ‘dots-acp serve’ y el token IPC (${e?.message ?? e}).`);
  }
}

/** Ask the daemon to deliver a prompt and yield reply chunks until done. */
export async function* promptViaDaemon(sessionId: string, turnId: string, text: string, signal: AbortSignal, port = IPC_PORT, token = loadOrCreateIpcToken()): AsyncGenerator<{ text: string; done: boolean }> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/prompt`, {
      method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId, turnId, text }),
    });
  } catch (e: any) {
    if (signal.aborted) return;
    throw new Error(`No se puede contactar con el daemon (¿está corriendo 'dots-acp serve'?): ${e?.message ?? e}`);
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
}
