import path from "node:path";
import fs from "node:fs";
import { Readable, Writable, PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { toDotText, AVAILABLE_COMMANDS } from "./prompt.js";
import { backend, closeContext, DOTS_NAME, RESPONSE_TIMEOUT_MS } from "./browser.js";
import { promptViaDaemon } from "./mcp/client.js";

/** The assistants offered in the client's model picker, each driving its own web chat. */
/**
 * Display names come from env or from config.json in the data dir, e.g.
 * {"names": {"dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S"}}.
 */
function userNames(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.names ?? {}; } catch { return {}; }
}
const NAMES = userNames();
const ASSISTANTS: { id: string; name: string; backend: Backend }[] = [
  { id: "dot", name: process.env.DOTS_DOT_NAME?.trim() || NAMES.dot || "Dot", backend: "chatgpt" },
  { id: "muse", name: process.env.DOTS_MUSE_NAME?.trim() || NAMES.muse || "Muse", backend: "meta" },
];
/** Older model ids still accepted from clients that remember them. */
const ALIASES: Record<string, string> = { friday: "dot", jarvis: "muse" };
const resolveId = (id: unknown) => (typeof id === "string" ? ALIASES[id] ?? id : "");
const DEFAULT_ASSISTANT = ASSISTANTS.find((a) => a.backend === BACKEND)!.id;
const assistant = (id: string) => ASSISTANTS.find((a) => a.id === resolveId(id)) ?? ASSISTANTS[0];
/** Unstable ACP `models` field: some clients (T3 Code) build their model list from it. */
const modelState = (current: string) => ({ currentModelId: current, availableModels: ASSISTANTS.map((a) => ({ modelId: a.id, name: a.name })) });
const modelConfig = (current: string) => [{
  id: "model", name: "Model", category: "model", type: "select" as const,
  currentValue: current, options: ASSISTANTS.map((a) => ({ value: a.id, name: a.name })),
}];
const MCP = process.env.DOTS_TRANSPORT === "mcp-events";
/** Test mode (see test/README.md): no browser, echo the prompt back. */
const FAKE = process.env.DOTS_ACP_FAKE === "1";
async function fakeTurn(text: string, onChunk: (t: string) => void, signal: AbortSignal): Promise<"end_turn" | "cancelled"> {
  const delay = Number(process.env.DOTS_ACP_FAKE_DELAY_MS ?? 0);
  if (delay > 0)
    await new Promise<void>((r) => {
      const t = setTimeout(r, delay);
      signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
    });
  if (signal.aborted) return "cancelled";
  onChunk(text);
  return "end_turn";
}

/** mcp-events transport: one turn through the local daemon. */
async function mcpTurn(sessionId: string, text: string, onChunk: (t: string) => void, signal: AbortSignal): Promise<"end_turn" | "cancelled"> {
  const timeout = AbortSignal.timeout(RESPONSE_TIMEOUT_MS);
  const both = AbortSignal.any([signal, timeout]);
  for await (const m of promptViaDaemon(sessionId, randomUUID(), text, both)) if (m.text) onChunk(m.text);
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

type Session = { assistant: string; abort?: AbortController; busy: Promise<unknown> };
const sessions = new Map<string, Session>();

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
function openSession(client: any, sessionId: string): string {
  if (!sessions.has(sessionId)) sessions.set(sessionId, { assistant: DEFAULT_ASSISTANT, busy: Promise.resolve() });
  setTimeout(() => {
    void client?.notify?.("session/update", {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands: AVAILABLE_COMMANDS },
    });
  }, 0);
  return sessionId;
}

/** One turn with the session's assistant; openDot retries if a previous open failed. */
async function sendTo(id: string, text: string, onChunk: (t: string) => void, signal: AbortSignal) {
  const b = backend(assistant(id).backend);
  return b.sendAndStream(await b.openDot(), text, onChunk, signal);
}

export async function runAgent() {
  const app = agent({ name: "dots-acp" })
    .onRequest("initialize", () => {
      // Prewarm the browser and Dot tab so the first prompt doesn't pay for it.
      if (!MCP && !FAKE) backend(BACKEND).openDot().catch((e) => log("precarga falló:", e?.message ?? e));
      return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: {} },
      agentInfo: { name: "dots-acp", title: `${ASSISTANTS.map((a) => a.name).join(" / ")}${DOTS_NAME ? ` (${DOTS_NAME})` : ""}${MCP ? " via MCP Events" : ""}`, version: "0.1.0" },
      authMethods: [],
      };
    })
    .onRequest("authenticate", () => ({}))
    .onRequest("session/new", async ({ client }: any) => ({ sessionId: openSession(client, randomUUID()), configOptions: modelConfig(DEFAULT_ASSISTANT), models: modelState(DEFAULT_ASSISTANT) }))
    // The Dot keeps its own history in the browser, so loading/resuming a session just reattaches to it.
    .onRequest("session/load", async ({ params, client }: any) => { openSession(client, params.sessionId); const cur = sessions.get(params.sessionId)!.assistant; return { configOptions: modelConfig(cur), models: modelState(cur) }; })
    .onRequest("session/resume", async ({ params, client }: any) => { openSession(client, params.sessionId); const cur = sessions.get(params.sessionId)!.assistant; return { configOptions: modelConfig(cur), models: modelState(cur) }; })
    .onRequest("session/prompt", async ({ params, client }) => {
      const s = sessions.get(params.sessionId);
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
        s.abort = new AbortController();
        const onChunk = (chunk: string) => {
          void client.notify("session/update", {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
          });
        };
        const reason = MCP
          ? await mcpTurn(params.sessionId, text, onChunk, s.abort.signal)
          : FAKE
          ? await fakeTurn(text, onChunk, s.abort.signal)
          : await sendTo(s.assistant, text, onChunk, s.abort.signal);
        s.abort = undefined;
        return { stopReason: reason };
      } catch (e: any) { log("turno falló:", e?.message ?? e); throw e; }
      });
      s.busy = run.catch(() => {});
      return run;
    })
    // Only one model exists; accept selections so clients don't error.
    // Picking F.R.I.D.A.Y or J.A.R.V.I.S in the client switches which web chat this session talks to.
    .onRequest("session/set_config_option", async ({ params }: any) => {
      const s = sessions.get(params.sessionId);
      if (s && params.configId === "model" && ASSISTANTS.some((a) => a.id === resolveId(params.value))) {
        s.assistant = resolveId(params.value);
        log(`sesión ${params.sessionId.slice(0, 8)} -> ${assistant(s.assistant).name}`);
        if (!MCP && !FAKE) backend(assistant(s.assistant).backend).openDot().catch((e) => log("precarga falló:", e?.message ?? e));
      }
      return { configOptions: modelConfig(s?.assistant ?? DEFAULT_ASSISTANT) };
    })
    // Unstable `session/set_model` and anything else the SDK doesn't know.
    .onRequest("*", async (ctx: any) => {
      const method = ctx?.method ?? ctx?.request?.method; const params = ctx?.params ?? {};
      if (method === "session/set_model") {
        const s = sessions.get(params.sessionId);
        if (s && ASSISTANTS.some((a) => a.id === resolveId(params.modelId))) {
          s.assistant = resolveId(params.modelId);
          log(`sesión ${String(params.sessionId).slice(0, 8)} -> ${assistant(s.assistant).name}`);
        }
        return {};
      }
      log(`método no soportado: ${method}`);
      throw RequestError.methodNotFound?.(method) ?? new Error(`method not found: ${method}`);
    })
    .onNotification("session/cancel", async ({ params }) => {
      sessions.get(params.sessionId)?.abort?.abort();
    });

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(tapStdin()) as unknown as ReadableStream<Uint8Array>,
  );
  const conn = app.connect(stream);
  log("ACP listo (stdio)");
  await conn.closed;
  await closeContext();
}
