import { connectorSteps, getTunnelUrl } from "../tunnel.js";
import http from "node:http";
import fs from "node:fs";
import { CONFIG_DIR } from "../paths.js";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import { deliver, safeEqual, secretKey, verifyCallback } from "./webhook.js";
import { log } from "../log.js";
import { chmodQuiet, ensurePrivateDir, writePrivateFile } from "../secure.js";
import { DELEGATE_TOOLS, PROJECT_TOOLS, ToolSessions, validToolToken } from "./tool-sessions.js";
import { TOOLS_ENABLED } from "../tools.js";
import { SHUTDOWN_TIMEOUT_MS, drainWithTimeout } from "../shutdown.js";

export { CONFIG_DIR };
export const IPC_PORT = Number(process.env.DOTS_IPC_PORT ?? 8788);
const DEFAULT_TTL_MS = 24 * 3600_000;
const MIN_TTL_MS = 60_000;
export const MIN_MCP_TOKEN_LENGTH = 24;
const MAX_MCP_BODY_BYTES = 1 << 20;
const MAX_MCP_HEADER_BYTES = 16 << 10;
const MAX_MCP_HEADERS = 100;
const MCP_READ_TIMEOUT_MS = 10_000;
const RATE_WINDOW_MS = 60_000;
const UNAUTHENTICATED_REQUESTS_PER_WINDOW = 30;
const MAX_RATE_CLIENTS = 4096;
const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8);
LOOPBACK.addAddress("::1", "ipv6");

const EVENT_DEF = {
  name: "t3.prompt",
  description: "A user prompt sent from T3 Code. Answer it by calling the t3_reply tool with the same sessionId and turnId, and done:true on the last call. When data.toolToken is present, pass it as toolToken to project tools for this turn.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object", required: ["sessionId", "turnId", "text"],
    properties: { sessionId: { type: "string" }, turnId: { type: "string" }, text: { type: "string" }, toolToken: { type: "string" } },
  },
};
const REPLY_TOOL = {
  name: "t3_reply",
  description: "Send (part of) the answer to a t3.prompt event back to T3 Code. Set done:true on the final call to end the turn.",
  inputSchema: {
    type: "object", required: ["sessionId", "turnId", "text", "done"],
    properties: { sessionId: { type: "string" }, turnId: { type: "string" }, text: { type: "string" }, done: { type: "boolean" } },
  },
};

export type Subscription = { id: string; name: string; arguments: unknown; url: string; secret: string; expiresAt: number | null };
export type DaemonOptions = { token: string; ipcToken?: string; stateDir: string; mcpPort: number; ipcPort: number; host?: string; verifyTimeoutMs?: number; retryBaseMs?: number; permissionTimeoutMs?: number; turnTimeoutMs?: number; trustLocalTunnel?: boolean; mcpReadTimeoutMs?: number };

const NO_SUB_ERROR =
  "No hay ninguna suscripción activa a t3.prompt (puede haber caducado mientras el daemon o el túnel estaban caídos). " +
  "Para arreglarlo: comprueba que el daemon y el túnel están en marcha y, en ChatGPT, desconecta y vuelve a conectar el conector MCP " +
  "(o abre una conversación con tu Dot (F.R.I.D.A.Y) para que vuelva a suscribirse a t3.prompt).";

class RpcError extends Error { constructor(public code: number, msg: string) { super(msg); } }

/** Read a secret file in `dir` (0600) or create it with a random value. */
function loadOrCreateSecret(dir: string, name: string): { token: string; created: boolean } {
  const f = path.join(dir, name);
  const read = () => {
    try {
      const t = fs.readFileSync(f, "utf8").trim();
      if (t) { chmodQuiet(f, 0o600); return t; }
    } catch {}
    return "";
  };
  const existing = read();
  if (existing) return { token: existing, created: false };
  ensurePrivateDir(dir);
  const token = randomBytes(24).toString("base64url");
  try {
    fs.writeFileSync(f, token + "\n", { flag: "wx", mode: 0o600 });
  } catch (e: any) {
    if (e?.code !== "EEXIST") throw e;
    // Another process created it first: converge on its token (or overwrite an empty file).
    const other = read();
    if (other) return { token: other, created: false };
    writePrivateFile(f, token + "\n");
  }
  chmodQuiet(f, 0o600);
  return { token, created: true };
}

export function loadOrCreateToken(dir = CONFIG_DIR): { token: string; created: boolean } {
  const configured = process.env.DOTS_MCP_TOKEN;
  const credentials = configured === undefined
    ? loadOrCreateSecret(dir, "mcp-token")
    : { token: configured, created: false };
  if (credentials.token.trim().length < MIN_MCP_TOKEN_LENGTH) {
    const source = configured === undefined ? "El archivo mcp-token" : "DOTS_MCP_TOKEN";
    throw new Error(`${source} debe contener un token de al menos ${MIN_MCP_TOKEN_LENGTH} caracteres.`);
  }
  return credentials;
}

export function rotateToken(publicOrigin: string | undefined, dir = CONFIG_DIR): string {
  let origin: URL;
  try { origin = new URL(publicOrigin ?? ""); } catch {
    throw new Error("Uso: dots-acp rotate-token https://<tu-host>");
  }
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.href !== origin.origin + "/") {
    throw new Error("Indica el origen HTTPS del túnel, sin ruta ni credenciales.");
  }
  if (process.env.DOTS_MCP_TOKEN !== undefined) {
    throw new Error("Quita DOTS_MCP_TOKEN de la configuración del daemon y del entorno antes de rotar mcp-token.");
  }
  ensurePrivateDir(dir);
  const token = randomBytes(24).toString("base64url");
  const staging = fs.mkdtempSync(path.join(dir, ".mcp-token-"));
  try {
    const temporary = path.join(staging, "mcp-token");
    fs.writeFileSync(temporary, token + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, path.join(dir, "mcp-token"));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return origin.origin + "/mcp/" + token;
}

class BodyReadError extends Error {
  constructor(readonly status: number) { super(); }
}

function readMcpBody(req: http.IncomingMessage, timeoutMs: number): Promise<string> {
  if (Number(req.headers["content-length"]) > MAX_MCP_BODY_BYTES) {
    return Promise.reject(new BodyReadError(413));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail(408), timeoutMs);
    function fail(status: number) {
      clearTimeout(timer);
      req.pause();
      reject(new BodyReadError(status));
    }
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MCP_BODY_BYTES) fail(413);
      else chunks.push(chunk);
    });
    req.once("aborted", () => fail(400));
    req.once("error", () => fail(400));
    req.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function mcpClientIp(req: http.IncomingMessage, trustLocalTunnel: boolean): string {
  const peer = req.socket.remoteAddress ?? "";
  const family = net.isIP(peer);
  if (!trustLocalTunnel || !family || !LOOPBACK.check(peer, family === 6 ? "ipv6" : "ipv4")) return peer;
  const [forwarded, ...duplicates] = req.headersDistinct["cf-connecting-ip"] ?? [];
  if (duplicates.length || !forwarded || forwarded.includes("%")) return peer;
  const version = net.isIP(forwarded);
  if (version === 6) return new URL("http://[" + forwarded + "]").hostname;
  return version === 4 ? forwarded : peer;
}

/** Token that local dots-acp agents send to the daemon's IPC port (Authorization: Bearer). */
export function loadOrCreateIpcToken(dir = CONFIG_DIR): string {
  const configured = process.env.DOTS_IPC_TOKEN;
  if (configured) {
    if (configured.trim().length < MIN_MCP_TOKEN_LENGTH) throw new Error(`DOTS_IPC_TOKEN debe contener un token de al menos ${MIN_MCP_TOKEN_LENGTH} caracteres.`);
    return configured;
  }
  return loadOrCreateSecret(dir, "ipc-token").token;
}

function readBody(req: http.IncomingMessage, max = 1 << 20): Promise<string> {
  return new Promise((res, rej) => {
    let n = 0; const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => { n += c.length; if (n > max) { rej(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rej);
  });
}

function ipv4Blocked(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 127 || a === 0 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Loopback, private (RFC1918/ULA) and link-local addresses a callback must not target. */
export function isBlockedAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v = net.isIP(h);
  if (v === 4) return ipv4Blocked(h);
  if (v === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return ipv4Blocked(mapped[1]);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(h)) {
      const [hi, lo] = h.slice(7).split(":").map((x) => parseInt(x, 16));
      return ipv4Blocked(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (h === "::1" || h === "::") return true;
    return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h);
  }
  return false;
}

type Waiter = (msg: { text: string; done: boolean; error?: string }) => void;

export class Daemon {
  subs = new Map<string, Subscription>();
  private waiters = new Map<string, Waiter>(); // key: serialized [sessionId, turnId]
  private mcp?: http.Server;
  private ipc?: http.Server;
  private subsFile: string;
  private readonly tools: ToolSessions;
  private readonly turnTimeoutMs: number;
  private readonly mcpReadTimeoutMs: number;
  private readonly trustLocalTunnel: boolean;
  private readonly rateClients = new Map<string, number>();
  private rateWindowStart = performance.now();
  readonly ipcToken: string;
  constructor(private o: DaemonOptions) {
    this.mcpReadTimeoutMs = o.mcpReadTimeoutMs ?? MCP_READ_TIMEOUT_MS;
    this.trustLocalTunnel = o.trustLocalTunnel ?? (process.env.DOTS_MCP_TRUST_LOCAL_TUNNEL === "1");
    this.ipcToken = o.ipcToken ?? loadOrCreateIpcToken(o.stateDir);
    const timeout = o.permissionTimeoutMs ?? Number(process.env.DOTS_MCP_PERMISSION_TIMEOUT_MS);
    this.tools = new ToolSessions(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 90_000);
    const turn = o.turnTimeoutMs ?? Number(process.env.DOTS_TURN_TIMEOUT_MS);
    this.turnTimeoutMs = Number.isSafeInteger(turn) && turn > 0 && turn <= 2_147_483_647 ? turn : 10 * 60_000;
    this.subsFile = path.join(o.stateDir, "subscriptions.json");
    try {
      for (const s of JSON.parse(fs.readFileSync(this.subsFile, "utf8")) as Subscription[]) this.subs.set(s.id, s);
    } catch {}
  }

  private persist() {
    ensurePrivateDir(this.o.stateDir);
    // Write-then-rename so a shutdown mid-write never leaves a truncated subscriptions file.
    const tmp = `${this.subsFile}.${process.pid}.tmp`;
    writePrivateFile(tmp, JSON.stringify([...this.subs.values()], null, 2));
    fs.renameSync(tmp, this.subsFile);
  }

  /** Drop expired subscriptions from memory and disk. */
  private pruneExpired() {
    const now = Date.now();
    let removed = false;
    for (const [id, s] of this.subs) if (s.expiresAt !== null && s.expiresAt <= now) { this.subs.delete(id); removed = true; }
    if (removed) this.persist();
  }

  activeSubs(): Subscription[] {
    this.pruneExpired();
    return [...this.subs.values()].filter((s) => s.name === "t3.prompt");
  }

  async start(): Promise<{ mcpPort: number; ipcPort: number }> {
    const host = this.o.host ?? process.env.DOTS_MCP_HOST ?? "127.0.0.1";
    if (!/^(127\.|::1$|localhost$)/.test(host)) log(`AVISO: MCP expuesto en ${host} (fuera de loopback); protégelo con TLS/proxy.`);
    // A thrown handler must never take the daemon down (unauthenticated requests reach handleMcp).
    const guard = (h: (q: http.IncomingMessage, r: http.ServerResponse) => Promise<void>) => (q: http.IncomingMessage, r: http.ServerResponse) =>
      void h(q, r).catch((e) => { log("petición falló:", e?.message ?? e); if (!r.headersSent) r.writeHead(500); if (!r.writableEnded) r.end(); });
    const handleMcp = guard((q, r) => this.handleMcp(q, r));
    this.mcp = http.createServer({
      maxHeaderSize: MAX_MCP_HEADER_BYTES,
      headersTimeout: this.mcpReadTimeoutMs,
      requestTimeout: 0, // A separate body deadline starts when headers are received.
      connectionsCheckingInterval: Math.min(this.mcpReadTimeoutMs, 1000),
    }, handleMcp);
    this.mcp.maxHeadersCount = 0; // Check the full count instead of letting Node silently truncate.
    this.mcp.on("checkContinue", handleMcp);
    this.ipc = http.createServer(guard((q, r) => this.handleIpc(q, r)));
    const listen = (server: http.Server, port: number, address: string) => new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, address, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    try {
      await listen(this.mcp, this.o.mcpPort, host);
      await listen(this.ipc, this.o.ipcPort, "127.0.0.1");
    } catch (error) {
      await this.close();
      throw error;
    }
    return { mcpPort: (this.mcp.address() as any).port, ipcPort: (this.ipc.address() as any).port };
  }

  /** Turns still waiting for a ChatGPT reply. */
  pendingTurns(): number { return this.waiters.size; }

  /**
   * Graceful shutdown: stop accepting connections, let in-flight turns finish for up to `drainMs`,
   * end the rest with an explicit error, persist subscriptions atomically and close tool sessions.
   */
  async close(drainMs = 0, deps: { sleep?: (ms: number) => Promise<unknown> } = {}) {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      // Servers stay open while draining: in-flight turns still need t3_reply/tool calls, which
      // may arrive on new connections. Only new /prompt turns are refused (see handleIpc).
      this.draining = true;
      const servers = [this.mcp, this.ipc].filter((s): s is http.Server => Boolean(s?.listening));
      if (drainMs > 0 && this.waiters.size) {
        const drained = new Promise<void>((resolve) => {
          const check = () => { if (!this.waiters.size) { clearInterval(timer); resolve(); } };
          const timer = setInterval(check, 25);
          timer.unref();
          check();
        });
        const ok = await drainWithTimeout([drained], drainMs, deps);
        if (!ok) log(`apagado: ${this.waiters.size} turno(s) sin terminar tras ${drainMs} ms; se cierran.`);
      }
      for (const w of [...this.waiters.values()]) {
        try { w({ text: "", done: true, error: "El daemon MCP se está apagando." }); } catch {}
      }
      this.waiters.clear();
      try { this.pruneExpired(); this.persist(); } catch (e: any) { log("apagado: no se pudieron guardar las suscripciones:", e?.message ?? e); }
      await this.tools.close();
      const closed = servers.map((s) => new Promise<void>((r) => s.close(() => r())));
      for (const s of servers) s.closeAllConnections();
      await Promise.all(closed);
    })();
    return this.closing;
  }
  private closing?: Promise<void>;
  private draining = false;

  private authorized(req: http.IncomingMessage): boolean {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://x"); } catch { return false; }
    if (url.pathname.startsWith("/mcp/")) return safeEqual(url.pathname.slice(5), this.o.token);
    const auth = req.headers.authorization ?? "";
    return url.pathname === "/mcp" && auth.startsWith("Bearer ") && safeEqual(auth.slice(7), this.o.token);
  }

  private unauthenticatedRetryAfter(req: http.IncomingMessage): number {
    const now = performance.now();
    if (now - this.rateWindowStart >= RATE_WINDOW_MS) {
      this.rateWindowStart = now;
      this.rateClients.clear();
    }
    const client = mcpClientIp(req, this.trustLocalTunnel);
    const count = this.rateClients.get(client);
    if (count === UNAUTHENTICATED_REQUESTS_PER_WINDOW || (count === undefined && this.rateClients.size >= MAX_RATE_CLIENTS)) {
      return Math.ceil((this.rateWindowStart + RATE_WINDOW_MS - now) / 1000);
    }
    this.rateClients.set(client, (count ?? 0) + 1);
    return 0;
  }

  private async handleMcp(req: http.IncomingMessage, res: http.ServerResponse) {
    const reject = (status: number, headers: Record<string, string> = {}) =>
      res.writeHead(status, { ...headers, connection: "close" }).end();
    if (req.rawHeaders.length > 2 * MAX_MCP_HEADERS) { reject(431); return; }
    if (!this.authorized(req)) {
      const retryAfter = this.unauthenticatedRetryAfter(req);
      if (retryAfter) reject(429, { "retry-after": String(retryAfter) });
      else reject(401);
      return;
    }
    if (req.method !== "POST") { reject(405, { allow: "POST" }); return; }
    if (req.headers.expect && !(Number(req.headers["content-length"]) > MAX_MCP_BODY_BYTES)) res.writeContinue();
    let msg: any;
    try {
      msg = JSON.parse(await readMcpBody(req, this.mcpReadTimeoutMs));
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof BodyReadError) { reject(error.status); return; }
      res.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
      return;
    }
    if (res.destroyed) return;
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const handleOne = async (m: any) => {
      if (m?.id === undefined || m?.id === null) {
        if (m?.method !== "tools/call") await this.rpc(m?.method, m?.params ?? {}).catch(() => {});
        return undefined;
      }
      try { return { jsonrpc: "2.0", id: m.id, result: await this.rpc(m.method, m.params ?? {}, abort.signal) }; }
      catch (e: any) {
        const err = e instanceof RpcError ? { code: e.code, message: e.message } : { code: -32603, message: "internal error" };
        return { jsonrpc: "2.0", id: m.id, error: err };
      }
    };
    if (Array.isArray(msg) && msg.length > 16) { res.writeHead(413).end(); return; }
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(handleOne))).filter(Boolean) : await handleOne(msg);
    if (res.destroyed) return;
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202).end(); return; }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!Array.isArray(msg) && msg.method === "initialize") headers["mcp-session-id"] = randomUUID();
    res.writeHead(200, headers).end(JSON.stringify(out));
  }

  async rpc(method: string, p: any, signal?: AbortSignal): Promise<any> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: p.protocolVersion ?? "2025-03-26",
          capabilities: { tools: {}, events: {} },
          serverInfo: { name: "dots-acp", version: "0.2.0" },
          instructions: "When you receive a t3.prompt event, answer the text by calling t3_reply with its sessionId and turnId; set done:true on the last call. When data.toolToken is present, pass it as toolToken to project tools for this turn.",
        };
      case "server/discover":
        return { resultType: "complete", supportedVersions: ["2026-07-28", "2025-06-18", "2025-03-26"], capabilities: { tools: {}, events: {} }, serverInfo: { name: "dots-acp", version: "0.2.0" } };
      case "ping": case "notifications/initialized": return {};
      case "tools/list": return { tools: TOOLS_ENABLED ? [REPLY_TOOL, ...PROJECT_TOOLS, ...DELEGATE_TOOLS] : [REPLY_TOOL] };
      case "tools/call": {
        if (p.name !== "t3_reply") {
          if (TOOLS_ENABLED && [...PROJECT_TOOLS, ...DELEGATE_TOOLS].some((tool) => tool.name === p.name)) return this.tools.call(p.name, p.arguments, signal);
          throw new RpcError(-32602, "unknown tool");
        }
        const a = p.arguments ?? {};
        if (typeof a.sessionId !== "string" || typeof a.turnId !== "string" || typeof a.text !== "string")
          return { isError: true, content: [{ type: "text", text: "sessionId, turnId and text are required strings" }] };
        const w = this.waiters.get(JSON.stringify([a.sessionId, a.turnId]));
        if (!w) return { isError: true, content: [{ type: "text", text: "No pending T3 turn with that sessionId/turnId (it may have finished, timed out or been cancelled)." }] };
        w({ text: a.text, done: a.done === true });
        return { content: [{ type: "text", text: a.done ? "Delivered; turn ended." : "Delivered." }] };
      }
      case "events/list": return { events: [EVENT_DEF], nextCursor: null };
      case "events/subscribe": return this.subscribe(p);
      case "events/unsubscribe": {
        for (const [id, s] of this.subs) if (s.name === p.name && s.url === p.delivery?.url) this.subs.delete(id);
        this.persist();
        return {};
      }
      default: throw new RpcError(-32601, "method not found");
    }
  }

  private async subscribe(p: any) {
    if (p.name !== "t3.prompt") throw new RpcError(-32602, "unknown event");
    const d = p.delivery ?? {};
    if (d.mode !== "webhook" || typeof d.url !== "string") throw new RpcError(-32602, "delivery.mode must be webhook with a url");
    try { secretKey(d.secret); } catch { throw new RpcError(-32602, "invalid webhook secret"); }
    let parsed: URL;
    try { parsed = new URL(d.url); } catch { throw new RpcError(-32602, "callback url is invalid"); }
    if (!d.url.startsWith("https://") && !process.env.DOTS_ALLOW_HTTP_CALLBACK) throw new RpcError(-32602, "callback url must be https");
    if (!process.env.DOTS_ALLOW_HTTP_CALLBACK) {
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      if (isBlockedAddress(host)) throw new RpcError(-32602, "callback url must not target a loopback, private or link-local address");
      if (!net.isIP(host)) {
        let addrs: { address: string }[] = [];
        try { addrs = await dns.promises.lookup(host, { all: true }); } catch {} // unreachable: verifyCallback reports it
        if (addrs.some((a) => isBlockedAddress(a.address))) throw new RpcError(-32602, "callback url resolves to a loopback, private or link-local address");
      }
    }
    this.pruneExpired();
    const existing = [...this.subs.values()].find((s) => s.name === p.name && s.url === d.url);
    const id = existing?.id ?? "sub_" + randomUUID();
    if (!existing || existing.secret !== d.secret) {
      const reason = await verifyCallback(d.url, d.secret, id, this.o.verifyTimeoutMs);
      if (reason) throw new RpcError(-32015, "callback verification failed");
    }
    const ttl = p.ttlMs === null ? null : Math.max(MIN_TTL_MS, typeof p.ttlMs === "number" ? p.ttlMs : DEFAULT_TTL_MS);
    const sub: Subscription = { id, name: p.name, arguments: p.arguments ?? {}, url: d.url, secret: d.secret, expiresAt: ttl === null ? null : Date.now() + ttl };
    this.subs.set(id, sub);
    this.persist();
    log(`suscripción activa ${id} -> ${d.url}`);
    return { id, refreshBefore: sub.expiresAt === null ? null : new Date(sub.expiresAt).toISOString(), cursor: null, truncated: false };
  }

  /** Deliver a t3.prompt to every active subscription. Returns number of successful deliveries. */
  async emitPrompt(payload: { sessionId: string; turnId: string; text: string; toolToken?: string }, signal?: AbortSignal): Promise<number> {
    const data = payload.toolToken
      ? { sessionId: payload.sessionId, turnId: payload.turnId, text: payload.text, toolToken: payload.toolToken }
      : { sessionId: payload.sessionId, turnId: payload.turnId, text: payload.text };
    let ok = 0;
    for (const s of this.activeSubs()) {
      if (signal?.aborted) break;
      const eventId = "evt_" + randomUUID();
      const body = JSON.stringify({ eventId, name: "t3.prompt", timestamp: new Date().toISOString(), data, cursor: null });
      const r = await deliver(s.url, s.secret, s.id, body, eventId, 5, this.o.retryBaseMs ?? 500, signal);
      if (signal?.aborted) break;
      if (r.ok) ok++;
      else {
        log(`entrega a ${s.id} falló: ${r.status} ${r.error ?? ""}`);
        if (r.status === 410) { this.subs.delete(s.id); this.persist(); }
      }
    }
    return ok;
  }

  /** IPC: POST /prompt {sessionId, turnId, text} -> NDJSON stream of {text, done} or {error}. */
  private async handleIpc(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), this.ipcToken)) { res.writeHead(401).end(); return; }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ subscriptions: this.activeSubs().length }));
      return;
    }
    if (req.method !== "POST") { res.writeHead(404).end(); return; }
    let p: any;
    try { p = JSON.parse(await readBody(req)); } catch { res.writeHead(400).end(); return; }
    if (res.destroyed) return;
    if (!p || typeof p !== "object" || Array.isArray(p)) { res.writeHead(400).end(); return; }
    if (req.url?.startsWith("/tools/") && TOOLS_ENABLED) return this.handleToolIpc(req.url, p, res);
    if (req.url !== "/prompt") { res.writeHead(404).end(); return; }
    if (!(typeof p.sessionId === "string" && p.sessionId && typeof p.turnId === "string" && p.turnId && typeof p.text === "string")) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "sessionId, turnId y text deben ser cadenas no vacías." }));
      return;
    }
    if (p.toolToken !== undefined && !validToolToken(p.toolToken)) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "toolToken no válido." }));
      return;
    }
    if (this.draining) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "5" }).end(JSON.stringify({ error: "El daemon MCP se está apagando; no acepta turnos nuevos." }));
      return;
    }
    const key = JSON.stringify([p.sessionId, p.turnId]);
    if (this.waiters.has(key)) {
      res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "Ya hay un turno pendiente con ese sessionId/turnId." }));
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (!this.activeSubs().length) {
      const steps = (({ url, fixed }) => connectorSteps(url, fixed))(await getTunnelUrl());
      res.end(JSON.stringify({ error: NO_SUB_ERROR + "\n" + steps + "\n(Ejecuta `dots-acp tunnel-url` para volver a verlo.)" }) + "\n");
      return;
    }
    res.flushHeaders();
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (this.waiters.get(key) === waiter) this.waiters.delete(key);
    };
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (this.waiters.get(key) !== waiter) return;
        cleanup();
        if (!res.writableEnded) res.end(JSON.stringify({ error: "Tiempo de espera agotado esperando respuesta de ChatGPT." }) + "\n");
      }, this.turnTimeoutMs);
      timer.unref();
    };
    const waiter: Waiter = (m) => {
      res.write(JSON.stringify(m) + "\n");
      if (m.done) { cleanup(); res.end(); } else arm();
    };
    this.waiters.set(key, waiter);
    arm();
    res.on("close", cleanup);
    const delivery = new AbortController();
    res.once("close", () => delivery.abort());
    let n: number;
    try {
      n = await this.emitPrompt({ sessionId: p.sessionId, turnId: p.turnId, text: p.text, ...(p.toolToken ? { toolToken: p.toolToken } : {}) }, delivery.signal);
    } catch (error) {
      if (this.waiters.get(key) === waiter) {
        cleanup();
        res.end(JSON.stringify({ error: "No se pudo entregar el evento t3.prompt a ChatGPT (ver logs del daemon)." }) + "\n");
      }
      throw error;
    }
    if (!n && this.waiters.get(key) === waiter) { cleanup(); res.end(JSON.stringify({ error: this.activeSubs().length ? "No se pudo entregar el evento t3.prompt a ChatGPT (ver logs del daemon)." : NO_SUB_ERROR }) + "\n"); }
  }

  private async handleToolIpc(url: string, p: any, res: http.ServerResponse) {
    const send = (body: unknown, status = 200) => {
      if (!res.destroyed) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    switch (url) {
      case "/tools/register": {
        const credentials = this.tools.register(p.sessionId, p.cwd, p.delegate);
        return send(credentials, "error" in credentials ? 409 : 200);
      }
      case "/tools/poll": {
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        const batch = await this.tools.poll(p, p.cursor, abort.signal);
        return batch ? send(batch) : send({ error: "Registro de sesión inactivo o cursor no válido." }, 409);
      }
      case "/tools/decision":
        return send({ accepted: this.tools.decide(p, p.toolCallId, p.allowed) });
      case "/tools/result":
        return send({ accepted: this.tools.complete(p, p.toolCallId, p.output, p.failed) });
      case "/tools/status": {
        const activity = this.tools.activity(p);
        return activity ? send(activity) : send({ error: "Registro de sesión inactivo." }, 409);
      }
      case "/tools/unregister": {
        const batch = this.tools.unregister(p, p.cursor);
        return batch ? send(batch) : send({ error: "Registro de sesión inactivo o cursor no válido." }, 409);
      }
      default: return send({ error: "Ruta IPC desconocida." }, 404);
    }
  }
}

export async function runServe(signal: AbortSignal) {
  const { token, created } = loadOrCreateToken();
  const mcpPort = Number(process.env.DOTS_MCP_PORT ?? 8787);
  const d = new Daemon({ token, stateDir: CONFIG_DIR, mcpPort, ipcPort: IPC_PORT });
  const bound = await d.start();
  if (created) log(`Token MCP generado y guardado en ${path.join(CONFIG_DIR, "mcp-token")}`);
  log(`MCP escuchando en http://127.0.0.1:${bound.mcpPort}/mcp/<token>  (o /mcp con cabecera Authorization; token en ${path.join(CONFIG_DIR, "mcp-token")})`);
  log(`IPC local en http://127.0.0.1:${bound.ipcPort}; suscripciones activas: ${d.activeSubs().length}`);
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  log(`apagando daemon MCP (hasta ${SHUTDOWN_TIMEOUT_MS} ms para ${d.pendingTurns()} turno(s) en curso)…`);
  await d.close(SHUTDOWN_TIMEOUT_MS);
  log("daemon MCP detenido.");
}
