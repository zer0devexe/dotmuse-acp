import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { toDotText, AVAILABLE_COMMANDS } from "./prompt.js";
import { openDot, sendAndStream, closeContext, DOTS_NAME, RESPONSE_TIMEOUT_MS } from "./browser.js";
import { promptViaDaemon } from "./mcp/client.js";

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

type Session = { page: Promise<Page>; abort?: AbortController; busy: Promise<unknown> };
const sessions = new Map<string, Session>();

export async function runAgent() {
  const app = agent({ name: "dots-acp" })
    .onRequest("initialize", () => {
      // Prewarm the browser and Dot tab so the first prompt doesn't pay for it.
      if (!MCP && !FAKE) openDot().catch((e) => log("precarga falló:", e?.message ?? e));
      return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, promptCapabilities: {} },
      agentInfo: { name: "dots-acp", title: `ChatGPT Dot${DOTS_NAME ? ` (${DOTS_NAME})` : ""}${MCP ? " via MCP Events" : ""}`, version: "0.1.0" },
      authMethods: [],
      };
    })
    .onRequest("authenticate", () => ({}))
    .onRequest("session/new", async ({ client }: any) => {
      const sessionId = randomUUID();
      const page = MCP || FAKE ? (new Promise<Page>(() => {}) as Promise<Page>) : openDot();
      page.catch((e) => log("openDot falló:", e?.message ?? e));
      sessions.set(sessionId, { page, busy: Promise.resolve() });
      // Advertise slash commands once the client knows the session.
      setTimeout(() => {
        void client?.notify?.("session/update", {
          sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands: AVAILABLE_COMMANDS },
        });
      }, 0);
      return { sessionId };
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.invalidParams?.(undefined, "unknown session") ?? new Error("unknown session");
      const rawText = params.prompt
        .map((b: any) => (b.type === "text" ? b.text : b.type === "resource_link" ? b.uri : ""))
        .filter(Boolean).join("\n\n");
      const text = toDotText(rawText);
      log(`prompt: ${rawText.length} caracteres recibidos -> ${text.length} enviados: ${JSON.stringify(text.slice(0, 80))}`);
      const run = s.busy.then(async () => {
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
          : await sendAndStream(await s.page, text, onChunk, s.abort.signal);
        s.abort = undefined;
        return { stopReason: reason };
      });
      s.busy = run.catch(() => {});
      return run;
    })
    .onNotification("session/cancel", async ({ params }) => {
      sessions.get(params.sessionId)?.abort?.abort();
    });

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  );
  const conn = app.connect(stream);
  log("ACP listo (stdio)");
  await conn.closed;
  await closeContext();
}
