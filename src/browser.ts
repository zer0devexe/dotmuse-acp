import { chromium, type BrowserContext, type Page } from "playwright";
import { DATA_DIR } from "./paths.js";
import path from "node:path";
import fs from "node:fs";
import { BACKEND, urlFor, selectorsFor, type Backend } from "./selectors.js";
import { log } from "./log.js";
import { ensurePrivateDir, escapeRegExp, writePrivateFile } from "./secure.js";
import {
  KeyedLock,
  acquireFileLock,
  ConversationStore,
  SharedSessionTracker,
  isConversationUrl,
} from "./sessions.js";
import type { ToolActivity } from "./mcp/tool-sessions.js";

/** Optional: which Dot to open by its sidebar name. Unset = your default Dot (chatgpt.com/dots/home). */
export const DOTS_NAME = process.env.DOTS_NAME?.trim() || "";
export const DOTS_HOME_URL = "https://chatgpt.com/dots/home";
export const DEFAULT_QUIET_MS = 20_000;
export const DEFAULT_SETTLE_MS = 4_000;
export const DEFAULT_CONTINUATION_MS = 20_000;
export const DEFAULT_MCP_TOOL_QUIET_MS = 20_000;

export function parseMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const RESPONSE_TIMEOUT_MS = parseMs(process.env.DOTS_TIMEOUT_MS, 300_000);

const FILLER_PREFIX =
  /^(?:(?:vale|ok|okay|perfecto|entendido|claro|bien|ahora|enseguida|en seguida|primero|luego|despues|a continuacion|entonces|bueno|genial|listo|de acuerdo|si|sure|alright|great|now|first|next|then|got it)[,.;:\s]+)+/;

const PENDING_REPLY_RE = new RegExp(
  "^(?:" +
    "voy a\\b|" +
    "(?:(?:te\\s+)?(?:lo|la|los|las)\\s+|te\\s+)?(?:compruebo|reviso|miro|busco|verifico|consulto|chequeo|ejecuto|pruebo|leo|abro|analizo|investigo)\\b|" +
    "(?:dejame|permiteme)\\b|" +
    "(?:dame|espera)\\s+(?:un\\s+)?(?:segundo|momento|instante|minuto)\\b|" +
    "un\\s+(?:segundo|momento|instante)\\b|" +
    "(?:estoy\\s+)?(?:comprobando|revisando|buscando|verificando|consultando|ejecutando|probando|leyendo|abriendo|mirando|analizando|investigando)\\b|" +
    "(?:estoy\\s+)?en\\s+ello\\b|" +
    "(?:let me|allow me to)\\s+(?:check|look|read|inspect|verify|search|run|test|open|review|see|find|fetch|grab|pull|examine|investigate)\\b|" +
    "(?:i(?:'ll| will| am going to|'m going to)|going to)\\s+(?:check|look|read|inspect|verify|search|run|test|open|review|see|find|fetch|grab|pull|examine|investigate)\\b|" +
    "(?:i(?:'m| am)\\s+)?(?:checking|looking|reading|inspecting|verifying|searching|running|testing|opening|reviewing|fetching|examining|investigating)\\b|" +
    "(?:one moment|just a (?:moment|second)|hold on|hang on|give me a (?:sec|second|moment)|on it)\\b" +
  ")",
);

/**
 * Heuristic: true when the assistant's latest message looks like a pending/introductory update
 * (ends with ":" or phrases like "voy a…", "compruebo…", "déjame…") before the final reply.
 */
export function looksLikePendingReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith(":")) return true;

  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "";
  const sentences = lastLine.split(/(?<=[.!?…])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] ?? lastLine;
  if (lastSentence.length > 260) return false;

  const normalized = lastSentence
    .replace(/^[\s\-*•>""«"'`(]+/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(FILLER_PREFIX, "");

  return PENDING_REPLY_RE.test(normalized);
}
// Headless Chromium gets a Cloudflare challenge on chatgpt.com, so default to headed.
const HEADLESS = process.env.DOTS_HEADLESS === "1";

/** File (0600, inside the 0700 profile) where the browser owner records its secret CDP WebSocket URL. */
const CDP_FILE = "dotmuse-cdp.json";
/** Cross-process lockfile (0600, inside the 0700 profile) serializing full turns on a shared chat tab. */
const TURN_LOCK_FILE_NAME = "dotmuse-turn.lock";

/**
 * Called by the process that launched the browser: records the per-launch WebSocket URL
 * (it contains a random id) so other dots-acp processes can attach without guessing.
 */
export async function recordOwnBrowser(profileDir: string, port: number) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!webSocketDebuggerUrl) throw new Error("CDP no devolvió webSocketDebuggerUrl");
  writePrivateFile(path.join(profileDir, CDP_FILE), JSON.stringify({ port, ws: webSocketDebuggerUrl }));
}

/**
 * WebSocket URL of the browser that owns `profileDir`, read from the file its owner wrote inside
 * the profile. Only our user can read it, and connecting to that exact URL (random per launch)
 * proves the process on the port is our browser, not another listener squatting the port.
 */
export function ownBrowserWsUrl(profileDir: string, port: number): string {
  let info: { port?: number; ws?: string };
  try { info = JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")); }
  catch { throw new Error(`El perfil ${profileDir} está en uso pero no encuentro ${CDP_FILE}; cierra el otro navegador.`); }
  const ws = info.ws ?? "";
  if (info.port !== port || !new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[\\w-]+$`).test(ws))
    throw new Error(`El navegador del perfil ${profileDir} no escucha en el puerto ${port}; no me conecto.`);
  return ws;
}

export type SendOptions = {
  /** Optional MCP tool activity signal for this session (active call count + last call timestamp). */
  toolActivity?: (refresh?: boolean) => Promise<ToolActivity> | ToolActivity;
};

export type TurnContext = {
  /** True if this session has its own dedicated web conversation; false if sharing the assistant's chat. */
  isolated: boolean;
  /** Current URL of the web conversation. */
  url: string;
  /** Sends one message in this conversation (caller already holds the full-turn lock). */
  send: (text: string, onDelta: (chunk: string) => void, signal: AbortSignal, opts?: SendOptions) => Promise<"end_turn" | "cancelled">;
};

export type BackendOptions = {
  dataDir?: string;
  profileDir?: string;
  pinnedUrl?: string;
  getContext?: () => Promise<BrowserContext>;
  sendRaw?: (page: Page, text: string, onDelta: (chunk: string) => void, signal: AbortSignal, opts?: SendOptions) => Promise<"end_turn" | "cancelled">;
  newChatSettleMs?: number;
  lockPollMs?: number;
  responseTimeoutMs?: number;
  quietMs?: number;
  settleMs?: number;
  continuationMs?: number;
  mcpToolQuietMs?: number;
  pollIntervalMs?: number;
};

type SessionEntry = {
  page: Page | null;
  isolated: boolean;
  urlSaved: boolean;
  savedUrl?: string;
};

function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.toString();
  } catch {
    return url;
  }
}

function sameHost(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).hostname === new URL(baseUrl).hostname;
  } catch {
    return false;
  }
}

export type BackendApi = ReturnType<typeof createBackend>;

/** One browser (own profile, port and window class) driving one web assistant. */
export function createBackend(kind: Backend, opts?: BackendOptions) {
const IS_META = kind === "meta";
const CHATGPT_URL = urlFor(kind);
const selectors = selectorsFor(kind);
const dataDir = opts?.dataDir ?? DATA_DIR;
const PROFILE_DIR = opts?.profileDir
  ?? ((kind === BACKEND && process.env.DOTS_PROFILE_DIR) || path.join(dataDir, IS_META ? "meta-profile" : "profile"));
const PINNED_URL = opts?.pinnedUrl !== undefined
  ? opts.pinnedUrl
  : (kind === BACKEND ? process.env.DOTS_CONVERSATION_URL : undefined);
const TURN_LOCK_FILE = path.join(PROFILE_DIR, TURN_LOCK_FILE_NAME);
const supportsNewChat = Boolean(selectors.newChatButton) && !PINNED_URL;
const newChatSettleMs = opts?.newChatSettleMs ?? 4_000;

const CDP_PORT = (kind === BACKEND && Number(process.env.DOTS_CDP_PORT)) || (IS_META ? 9334 : 9333);
const WINDOW_CLASS = IS_META ? "muse-acp" : "dots-acp";
const conversations = new ConversationStore(dataDir);
const sharedTracker = new SharedSessionTracker(PROFILE_DIR);
const turnLocks = new KeyedLock();

let ctxPromise: Promise<BrowserContext> | null = null;
/** True when attached to another process's browser: never close the whole browser or clobber its tabs. */
let sharedBrowser = false;

async function getContext(headless = HEADLESS, visible = false): Promise<BrowserContext> {
  if (opts?.getContext) return opts.getContext();
  if (!ctxPromise) {
    // The profile holds the logged-in cookies: owner only.
    ensurePrivateDir(PROFILE_DIR);
    ctxPromise = chromium
      .launchPersistentContext(PROFILE_DIR, {
        headless,
        handleSIGINT: false,
        handleSIGTERM: false,
        viewport: { width: 1280, height: 900 },
        // Own window class so window managers can hide it (e.g. Hyprland special workspace).
        // The debugging port lets other dots-acp processes (one per T3 chat) share this browser.
        args: [
          "--disable-blink-features=AutomationControlled",
          `--remote-debugging-port=${CDP_PORT}`,
          "--remote-debugging-address=127.0.0.1",
          ...(!visible && process.platform === "linux" ? [`--class=${WINDOW_CLASS}`] : []),
        ],
      })
      .then(async (ctx) => {
        await recordOwnBrowser(PROFILE_DIR, CDP_PORT).catch((e) => log("no pude registrar el navegador para compartirlo:", e?.message ?? e));
        return ctx;
      })
      .catch(async (e) => {
        if (!/existing browser session|ProcessSingleton|in use/i.test(String(e?.message ?? e))) throw e;
        // Another dots-acp already owns the profile: attach to its browser instead.
        log(`perfil en uso; me conecto al navegador existente (puerto ${CDP_PORT})`);
        const browser = await chromium.connectOverCDP(await ownBrowserWsUrl(PROFILE_DIR, CDP_PORT));
        sharedBrowser = true;
        return browser.contexts()[0] ?? (await browser.newContext());
      });
    ctxPromise.then((c) => c.on("close", () => (ctxPromise = null))).catch(() => (ctxPromise = null));
  }
  return ctxPromise;
}

const sessionEntries = new Map<string, SessionEntry>();
const claimedPages = new WeakSet<Page>();
const isolatedPages = new WeakSet<Page>();
let dotPage: Promise<Page> | null = null;

async function closeContext() {
  if (sharedBrowser) {
    // Close only isolated tabs we created whose conversation URL is already persisted.
    for (const entry of sessionEntries.values()) {
      if (entry.isolated && entry.urlSaved && entry.page && !entry.page.isClosed()) {
        await entry.page.close().catch(() => {});
      }
    }
  }
  sessionEntries.clear();
  dotPage = null;
  if (ctxPromise) {
    const ctx = await ctxPromise.catch(() => null);
    if (sharedBrowser) await ctx?.browser()?.close().catch(() => {}); // only disconnects
    else await ctx?.close().catch(() => {});
  }
  ctxPromise = null;
}

async function waitComposerOrLogin(page: Page): Promise<"composer" | "unknown"> {
  const composerOrLogin = await Promise.race([
    page.waitForSelector(selectors.composer, { timeout: 30_000 }).then(() => "composer" as const),
    page.waitForSelector(selectors.loginButton, { timeout: 30_000 }).then(() => "login" as const),
  ]).catch(() => "unknown" as const);
  if (composerOrLogin === "login")
    throw new Error(`No hay sesión en ${CHATGPT_URL}. Ejecuta \`dots-acp login\`${IS_META ? " con DOTS_BACKEND=meta" : ""} primero.`);
  return composerOrLogin;
}

async function countConversationMessages(page: Page): Promise<number> {
  const u = await page.locator(selectors.userMessage).count().catch(() => 0);
  const a = await page.locator(selectors.assistantMessage).count().catch(() => 0);
  return u + a;
}

/** Tries to start a brand-new isolated chat in `page` (e.g. Muse side chat). */
async function tryStartNewChat(page: Page): Promise<{ ok: boolean; reason?: string }> {
  if (!selectors.newChatButton) return { ok: false, reason: "unsupported" };
  const beforeUrl = page.url();
  const beforeMsgs = await countConversationMessages(page);

  const newChatBtn = page.locator(selectors.newChatButton).first();
  let visible = await newChatBtn.isVisible().catch(() => false);
  if (!visible && selectors.sidebarToggle) {
    const toggle = page.locator(selectors.sidebarToggle).first();
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click({ timeout: 2_000 }).catch(() => {});
      await newChatBtn.waitFor({ state: "visible", timeout: 2_000 }).catch(() => {});
      visible = await newChatBtn.isVisible().catch(() => false);
    }
  }
  if (!visible) return { ok: false, reason: "no_button" };

  try {
    await newChatBtn.click({ timeout: 5_000 });
  } catch {
    return { ok: false, reason: "click_failed" };
  }

  const deadline = Date.now() + newChatSettleMs;
  while (Date.now() < deadline) {
    if (page.url() !== beforeUrl) break;
    if (beforeMsgs > 0 && (await countConversationMessages(page)) === 0) break;
    await page.waitForTimeout(100);
  }

  await page.waitForSelector(selectors.composer, { timeout: 15_000 }).catch(() => {});
  const afterUrl = page.url();
  const afterMsgs = await countConversationMessages(page);
  if (afterUrl !== beforeUrl && isConversationUrl(afterUrl, CHATGPT_URL)) return { ok: true };
  if (afterMsgs === 0) return { ok: true };
  return { ok: false, reason: "unchanged" };
}

async function claimBlankOrNewTab(ctx: BrowserContext): Promise<Page> {
  const blank = ctx.pages().find((p) => !claimedPages.has(p) && !p.isClosed() && p.url() === "about:blank");
  const page = blank ?? (await ctx.newPage());
  claimedPages.add(page);
  return page;
}

function captureUrl(sessionId: string, entry: SessionEntry) {
  if (!entry.isolated || !entry.page || entry.page.isClosed()) return;
  const cur = entry.page.url();
  if (isConversationUrl(cur, CHATGPT_URL) && cur !== entry.savedUrl) {
    entry.savedUrl = cur;
    entry.urlSaved = true;
    conversations.set(kind, sessionId, cur);
    log(`conversación guardada (${sessionId.slice(0, 8)}): ${cur}`);
  }
}

/**
 * Opens or reattaches the dedicated tab/conversation for `(sessionId, kind)`.
 * Returns `{ isolated: false, page: null }` if the site cannot start a new chat
 * (caller then falls back to the shared tab under the shared turn lock).
 */
async function openSessionConversation(sessionId: string, signal?: AbortSignal): Promise<SessionEntry | null> {
  return turnLocks.withLock(`open:${kind}`, signal, async () => {
    const existing = sessionEntries.get(sessionId);
    if (existing && existing.page && !existing.page.isClosed()) return existing;
    if (existing) sessionEntries.delete(sessionId);

    const ctx = await getContext();
    const savedUrl = conversations.get(kind, sessionId);
    let page: Page | null = null;

    if (savedUrl) {
      const targetNorm = normalizeUrl(savedUrl);
      const matchingTab = ctx.pages().find(
        (p) => !claimedPages.has(p) && !p.isClosed() && normalizeUrl(p.url()) === targetNorm,
      );
      if (matchingTab) {
        claimedPages.add(matchingTab);
        page = matchingTab;
        const status = await waitComposerOrLogin(page);
        if (status === "composer" && isConversationUrl(page.url(), CHATGPT_URL)) {
          const entry: SessionEntry = { page, isolated: true, urlSaved: true, savedUrl: page.url() };
          isolatedPages.add(page);
          sessionEntries.set(sessionId, entry);
          page.on("close", () => sessionEntries.delete(sessionId));
          log(`sesión ${sessionId.slice(0, 8)} reconectada a pestaña: ${page.url()}`);
          return entry;
        }
      } else {
        page = await claimBlankOrNewTab(ctx);
        try {
          await page.goto(savedUrl, { waitUntil: "domcontentloaded" });
          const status = await waitComposerOrLogin(page);
          if (status === "composer" && isConversationUrl(page.url(), CHATGPT_URL)) {
            const cur = page.url();
            if (cur !== savedUrl) conversations.set(kind, sessionId, cur);
            const entry: SessionEntry = { page, isolated: true, urlSaved: true, savedUrl: cur };
            isolatedPages.add(page);
            sessionEntries.set(sessionId, entry);
            page.on("close", () => sessionEntries.delete(sessionId));
            log(`sesión ${sessionId.slice(0, 8)} restaurada: ${cur}`);
            return entry;
          }
          log(`conversación guardada ya no es válida (${sessionId.slice(0, 8)}); abriendo chat nuevo`);
          conversations.delete(kind, sessionId);
        } catch (e) {
          if (String((e as any)?.message ?? "").includes("No hay sesión")) {
            if (ctx.pages().length > 1) await page.close().catch(() => {});
            throw e;
          }
          log(`no pude restaurar conversación (${sessionId.slice(0, 8)}); abriendo chat nuevo`);
          conversations.delete(kind, sessionId);
        }
      }
    }

    if (!page) page = await claimBlankOrNewTab(ctx);
    try {
      if (!sameHost(page.url(), CHATGPT_URL) || isConversationUrl(page.url(), CHATGPT_URL)) {
        await page.goto(CHATGPT_URL, { waitUntil: "domcontentloaded" });
      }
      await waitComposerOrLogin(page);
    } catch (e) {
      if (ctx.pages().length > 1) await page.close().catch(() => {});
      throw e;
    }

    const started = await tryStartNewChat(page);
    if (started.ok) {
      const url = page.url();
      const entry: SessionEntry = { page, isolated: true, urlSaved: false };
      isolatedPages.add(page);
      sessionEntries.set(sessionId, entry);
      page.on("close", () => sessionEntries.delete(sessionId));
      captureUrl(sessionId, entry);
      log(`sesión ${sessionId.slice(0, 8)} en chat aislado: ${url}`);
      return entry;
    }

    log(
      `no pude iniciar un chat nuevo en ${CHATGPT_URL} (${started.reason ?? "desconocido"}); ` +
      `usando conversación compartida (ajusta selectors.newChatButton en src/selectors.ts si cambió la web)`,
    );
    const hasOtherSiteTab = ctx.pages().some((p) => p !== page && !p.isClosed() && sameHost(p.url(), CHATGPT_URL));
    if (sharedBrowser || hasOtherSiteTab) {
      await page.close().catch(() => {});
    } else if (!dotPage) {
      dotPage = Promise.resolve(page);
      page.on("close", () => (dotPage = null));
    }
    return { page: null, isolated: false, urlSaved: false };
  });
}

/** Returns the warm shared tab (Dot, pinned URL, or fallback), opening it once per process. */
async function openDot(): Promise<Page> {
  if (dotPage) {
    const existing = await dotPage.catch(() => null);
    if (existing && !existing.isClosed()) return existing;
    dotPage = null;
  }
  dotPage = openDotFresh();
  dotPage.then((p) => p.on("close", () => (dotPage = null))).catch(() => (dotPage = null));
  return dotPage;
}

async function openDotFresh(): Promise<Page> {
  const ctx = await getContext();
  // Reuse the site's non-isolated tab if one is already open, drop stray unclaimed blank tabs.
  const pages = ctx.pages();
  for (const p of pages) {
    if (!claimedPages.has(p) && !isolatedPages.has(p) && p.url() === "about:blank" && ctx.pages().length > 1) {
      await p.close().catch(() => {});
    }
  }
  const reusable = ctx.pages().filter((p) =>
    !isolatedPages.has(p) && !p.isClosed() && (!IS_META || Boolean(PINNED_URL) || !isConversationUrl(p.url(), CHATGPT_URL)),
  );
  const page = reusable.find((p) => sameHost(p.url(), CHATGPT_URL))
    ?? reusable.find((p) => p.url() === "about:blank")
    ?? (await ctx.newPage());

  // If the shared tab is already on the target page and ready, avoid clobbering it with a reload.
  const alreadyOnTarget = PINNED_URL
    ? normalizeUrl(page.url()) === normalizeUrl(PINNED_URL)
    : IS_META
      ? sameHost(page.url(), CHATGPT_URL) && !isConversationUrl(page.url(), CHATGPT_URL)
      : !DOTS_NAME && page.url().startsWith(DOTS_HOME_URL);
  if (alreadyOnTarget && (await page.locator(selectors.composer).first().isVisible().catch(() => false))) {
    log("Dot ya abierto:", page.url());
    return page;
  }

  await page.goto(CHATGPT_URL, { waitUntil: "domcontentloaded" });
  await waitComposerOrLogin(page);

  if (PINNED_URL) {
    await page.goto(PINNED_URL, { waitUntil: "domcontentloaded" });
  } else if (IS_META) {
    // muse.ai: chat on the home page; the conversation continues in this tab.
  } else if (!DOTS_NAME) {
    await page.goto(DOTS_HOME_URL, { waitUntil: "domcontentloaded" });
  } else {
    // The Dot entry is not always an <a>; fall back to any element with the exact name
    // (tolerating a trailing dot).
    const base = escapeRegExp(DOTS_NAME.replace(/\.$/, ""));
    const entry = page
      .locator(selectors.sidebarEntry(DOTS_NAME))
      .or(page.getByText(new RegExp(`^\\s*${base}\\.?\\s*$`)))
      .first();
    try {
      await entry.waitFor({ state: "visible", timeout: 15_000 });
    } catch {
      throw new Error(
        `No encuentro "${DOTS_NAME}" en la barra lateral. Ajusta DOTS_NAME, DOTS_CONVERSATION_URL o src/selectors.ts.`,
      );
    }
    await entry.click();
  }
  await page.waitForSelector(selectors.composer, { timeout: 30_000 });
  log("Dot abierto:", page.url());
  return page;
}

/** How many of the user's own messages contain `sent`. */
async function countMine(page: Page, sent: string): Promise<number> {
  return page.evaluate(
    ({ self, sent }) => {
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const want = norm(sent).slice(0, 200);
      return Array.from(document.querySelectorAll(self)).filter((e) => norm((e as HTMLElement).innerText ?? "").includes(want)).length;
    },
    { self: selectors.userMessage, sent },
  );
}

/**
 * Dot replies that appear after the user's latest message containing `sent`, in DOM order.
 * Anchoring on our own message avoids picking up history that loads lazily.
 */
async function repliesAfter(page: Page, sent: string): Promise<{ id: string; text: string }[]> {
  return page.evaluate(
    ({ msg, md, self, sent }) => {
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const want = norm(sent).slice(0, 200);
      const mine = Array.from(document.querySelectorAll(self)).filter((e) =>
        norm((e as HTMLElement).innerText ?? "").includes(want),
      );
      const anchor = mine[mine.length - 1];
      if (!anchor) return [];
      return Array.from(document.querySelectorAll(msg))
        .filter((el) => anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
        .map((el, i) => {
          const body = (el.querySelector(md) as HTMLElement | null) ?? (el as HTMLElement);
          return { id: el.getAttribute("data-message-id") || `r${i}`, text: (body.innerText ?? "").replace(/^\s*Assistant message:\s*/, "") };
        });
    },
    { msg: selectors.assistantMessage, md: selectors.assistantMarkdown, self: selectors.userMessage, sent },
  );
}

/** True if a loading/typing indicator is visible after our latest message (Dot still working). */
async function busyAfter(page: Page, sent: string): Promise<boolean> {
  return page.evaluate(
    ({ self, busy, sent }) => {
      const norm = (t: string) => t.replace(/\s+/g, " ").trim();
      const want = norm(sent).slice(0, 200);
      const mine = Array.from(document.querySelectorAll(self)).filter((e) => norm((e as HTMLElement).innerText ?? "").includes(want));
      const anchor = mine[mine.length - 1];
      if (!anchor) return false;
      return Array.from(document.querySelectorAll(busy)).some((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !!(anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
    },
    { self: selectors.userMessage, busy: selectors.busyIndicator, sent },
  );
}

/**
 * Legacy single-message helper: serializes on the shared backend lock when called directly.
 * Prefer `runTurn` for full agentLoop turns so multi-step tool rounds never interleave.
 */
async function sendAndStream(
  page: Page,
  text: string,
  onDelta: (chunk: string) => void,
  signal: AbortSignal,
  sendOpts?: SendOptions,
): Promise<"end_turn" | "cancelled"> {
  const res = await turnLocks.withLock(`shared:${kind}`, signal, () => sendRaw(page, text, onDelta, signal, sendOpts));
  return res ?? "cancelled";
}

const sendRaw = opts?.sendRaw ?? sendAndStreamNow;

async function sendAndStreamNow(
  page: Page,
  text: string,
  onDelta: (chunk: string) => void,
  signal: AbortSignal,
  sendOpts?: SendOptions,
): Promise<"end_turn" | "cancelled"> {
  const pollIntervalMs = opts?.pollIntervalMs ?? 400;
  // Let lazily-loaded history settle, then remember every message already on screen.
  // Wait for history to stop loading, then remember every Dot message already on screen:
  // only messages that appear after we send are part of this turn.
  let prevCount = -1;
  for (let i = 0; i < 15; i++) {
    const n = await page.locator(selectors.assistantMessage).count();
    if (n === prevCount && n > 0) break;
    prevCount = n;
    await page.waitForTimeout(pollIntervalMs);
  }
  const seen = new Set<string>(await page.evaluate(
    (msg) => Array.from(document.querySelectorAll(msg)).map((el, i) => el.getAttribute("data-message-id") || `old${i}`),
    selectors.assistantMessage,
  ));
  const mineBefore = await countMine(page, text);
  // Type, making sure the text actually landed (the page may still be hydrating).
  const composer = page.locator(selectors.composer).first();
  const send = page.locator(selectors.sendButton).first();
  for (let attempt = 0; ; attempt++) {
    await composer.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
    await page.keyboard.insertText(text);
    const ok = await send.isEnabled({ timeout: 0 }).catch(() => false);
    // Textareas keep their text in .value, contenteditables in innerText.
    const typed = ((await composer.evaluate((e: any) => e.value ?? e.innerText ?? "").catch(() => "")) as string).trim();
    if (ok && typed.length > 0) break;
    if (typed.length > 0 && attempt >= 3) { await page.keyboard.press("Enter"); break; }
    if (attempt % 5 === 4) log(`escribiendo: intento ${attempt} enviado=${ok} texto=${JSON.stringify(typed.slice(0, 40))}`);
    if (attempt >= 20) throw new Error("No pude escribir en el chat del Dot.");
    await page.waitForTimeout(250);
  }
  if (await send.isEnabled({ timeout: 0 }).catch(() => false)) await send.click();
  // Confirm our message shows up; otherwise fail fast instead of waiting minutes.
  const sentDeadline = Date.now() + 10_000;
  // Wait for a NEW copy of our message, so an identical earlier one isn't used as the anchor.
  while ((await countMine(page, text)) <= mineBefore) {
    if (Date.now() > sentDeadline) throw new Error("El mensaje no apareció en el chat del Dot.");
    await page.waitForTimeout(Math.min(150, pollIntervalMs));
  }

  const responseTimeoutMs = opts?.responseTimeoutMs ?? parseMs(process.env.DOTS_TIMEOUT_MS, RESPONSE_TIMEOUT_MS);
  const deadline = Date.now() + responseTimeoutMs;
  // Dots often send a short "on it" message, run tools with no visible streaming, then send
  // the real answer. So after a message we wait a long quiet period before ending the turn.
  const quietMs = opts?.quietMs ?? parseMs(process.env.DOTS_QUIET_MS, DEFAULT_QUIET_MS);
  // Once the page's own "working" indicator has been seen, wait a short grace period after it
  // disappears in case a new message or indicator shows up before closing the turn.
  const settleMs = opts?.settleMs ?? parseMs(process.env.DOTS_SETTLE_MS, DEFAULT_SETTLE_MS);
  // Extend the wait when the latest message ends in ":" or a pending phrase ("voy a…", "compruebo…", "déjame…").
  const continuationMs = opts?.continuationMs ?? parseMs(process.env.DOTS_CONTINUATION_MS, DEFAULT_CONTINUATION_MS);
  // Keep waiting while an MCP tool call is active or finished recently.
  const mcpToolQuietMs = opts?.mcpToolQuietMs ?? parseMs(process.env.DOTS_MCP_TOOL_QUIET_MS, DEFAULT_MCP_TOOL_QUIET_MS);

  const isMcpBusy = (activity: ToolActivity, now: number) =>
    activity.activeCalls > 0 || (activity.lastCallAt !== null && now - activity.lastCallAt < mcpToolQuietMs);

  let sawBusy = false;
  let wasStreaming = false;
  let busyEndedAt = 0;
  let lastMessageText = "";
  let sawMcpTool = false;
  let lastToolRefreshAt = 0;
  const toolRefreshIntervalMs = Math.min(2_000, Math.max(50, mcpToolQuietMs));
  const emitted = new Map<string, string>(); // message id -> text already sent
  let stableSince = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) {
      await page.locator(selectors.stopButton).first().click({ timeout: 2000 }).catch(() => {});
      return "cancelled";
    }
    await page.waitForTimeout(pollIntervalMs);
    if (signal.aborted) {
      await page.locator(selectors.stopButton).first().click({ timeout: 2000 }).catch(() => {});
      return "cancelled";
    }
    const fresh = (await repliesAfter(page, text)).filter((m) => !seen.has(m.id) && m.text.trim());
    for (const m of fresh) {
      const prev = emitted.get(m.id);
      if (prev === undefined) {
        if (emitted.size > 0) onDelta("\n\n");
        onDelta(m.text); emitted.set(m.id, m.text); stableSince = Date.now();
      } else if (m.text !== prev) {
        if (m.text.startsWith(prev)) onDelta(m.text.slice(prev.length));
        else log("re-render detectado; texto no incremental");
        emitted.set(m.id, m.text); stableSince = Date.now();
      }
      lastMessageText = m.text;
    }
    const streaming = (await page.locator(selectors.stopButton).first().isVisible().catch(() => false))
      || (await busyAfter(page, text));
    const now = Date.now();
    if (streaming) {
      stableSince = now;
      sawBusy = true;
    } else if (wasStreaming) {
      busyEndedAt = now;
    }
    wasStreaming = streaming;

    let mcpBusy = false;
    if (sendOpts?.toolActivity) {
      let activity = await sendOpts.toolActivity(false);
      if (activity.activeCalls > 0 && now - lastToolRefreshAt >= toolRefreshIntervalMs) {
        lastToolRefreshAt = now;
        activity = await sendOpts.toolActivity(true);
      }
      if (activity.activeCalls > 0 || activity.lastCallAt !== null) sawMcpTool = true;
      mcpBusy = isMcpBusy(activity, now);
    }

    if (emitted.size > 0 && !streaming && !mcpBusy) {
      const looksPending = looksLikePendingReply(lastMessageText);
      const baseWaitMs = sawBusy ? settleMs : quietMs;
      const requiredWaitMs = looksPending ? Math.max(baseWaitMs, continuationMs) : baseWaitMs;
      const quietSince = Math.max(stableSince, busyEndedAt);
      if (now - quietSince >= requiredWaitMs) {
        if (sendOpts?.toolActivity) {
          lastToolRefreshAt = Date.now();
          const confirmed = await sendOpts.toolActivity(true);
          if (confirmed.activeCalls > 0 || confirmed.lastCallAt !== null) sawMcpTool = true;
          if (isMcpBusy(confirmed, Date.now())) continue;
        }
        log(
          `fin de turno: ${emitted.size} mensaje(s) del Dot ` +
          `(indicador ${sawBusy ? "visto" : "no visto"}` +
          `${looksPending ? ", espera extendida" : ""}` +
          `${sawMcpTool ? ", MCP usado" : ""})`,
        );
        return "end_turn";
      }
    }
  }
  log("timeout esperando respuesta");
  return "end_turn";
}

async function runWithSharedLock(
  signal: AbortSignal,
  fn: (ctx: TurnContext) => Promise<"end_turn" | "cancelled">,
): Promise<"end_turn" | "cancelled"> {
  const releaseMem = await turnLocks.acquire(`shared:${kind}`, signal);
  if (!releaseMem) return "cancelled";
  let releaseFile: (() => void) | null = null;
  try {
    releaseFile = await acquireFileLock(TURN_LOCK_FILE, signal, { pollMs: opts?.lockPollMs });
    if (!releaseFile) return "cancelled";
    const page = await openDot();
    if (signal.aborted) return "cancelled";
    return await fn({
      isolated: false,
      url: page.url(),
      send: (text, onDelta, sig, sendOpts) => sendRaw(page, text, onDelta, sig, sendOpts),
    });
  } finally {
    releaseFile?.();
    releaseMem();
  }
}

/**
 * Runs a complete ACP turn (initial prompt + all tool rounds in agentLoop) for `sessionId`.
 * - For backends supporting per-session chats (Muse), opens/restores a dedicated tab and chat URL.
 * - For shared chats (ChatGPT Dot, pinned URL, or fallback), serializes the entire turn both
 *   in-process and across processes sharing the browser.
 */
async function runTurn(
  sessionId: string,
  signal: AbortSignal,
  fn: (ctx: TurnContext) => Promise<"end_turn" | "cancelled">,
): Promise<"end_turn" | "cancelled"> {
  if (!supportsNewChat) return runWithSharedLock(signal, fn);

  const releaseSession = await turnLocks.acquire(`session:${kind}:${sessionId}`, signal);
  if (!releaseSession) return "cancelled";
  try {
    const entry = await openSessionConversation(sessionId, signal);
    if (!entry || signal.aborted) return "cancelled";
    if (entry.isolated && entry.page) {
      const page = entry.page;
      return await fn({
        isolated: true,
        url: page.url(),
        send: async (text, onDelta, sig, sendOpts) => {
          const res = await sendRaw(page, text, onDelta, sig, sendOpts);
          captureUrl(sessionId, entry);
          return res;
        },
      });
    }
    return await runWithSharedLock(signal, fn);
  } finally {
    releaseSession();
  }
}

/** Prewarms the browser safely without navigating tabs owned by another process or creating empty chats. */
async function prewarm() {
  await getContext();
  if (sharedBrowser || supportsNewChat) return;
  const releaseMem = await turnLocks.acquire(`shared:${kind}`);
  if (!releaseMem) return;
  let releaseFile: (() => void) | null = null;
  try {
    releaseFile = await acquireFileLock(TURN_LOCK_FILE, undefined, { pollMs: opts?.lockPollMs });
    if (!releaseFile) return;
    await openDot();
  } finally {
    releaseFile?.();
    releaseMem();
  }
}

/** Forgets a throwaway session (a delegated task): closes its own tab and drops its saved chat URL. */
async function releaseSession(sessionId: string) {
  const entry = sessionEntries.get(sessionId);
  sessionEntries.delete(sessionId);
  conversations.delete(kind, sessionId);
  if (entry?.isolated && entry.page && !entry.page.isClosed()) await entry.page.close().catch(() => {});
}

const didSessionSwitch = (sessionId: string, cwd: string) => sharedTracker.didSwitch(sessionId, cwd);
const recordSharedSession = (sessionId: string, cwd: string) => sharedTracker.record(sessionId, cwd);

return {
  kind,
  PROFILE_DIR,
  supportsNewChat,
  getContext,
  closeContext,
  openDot,
  prewarm,
  sendAndStream,
  runTurn,
  releaseSession,
  didSessionSwitch,
  recordSharedSession,
};
}

const backends = new Map<Backend, BackendApi>();
/** Lazily created, one per backend per process. */
export function backend(kind: Backend): BackendApi {
  let b = backends.get(kind);
  if (!b) backends.set(kind, (b = createBackend(kind)));
  return b;
}
export async function closeAll() { for (const b of backends.values()) await b.closeContext(); }

// Default backend (DOTS_BACKEND) for login and older callers.
const def = backend(BACKEND);
export const PROFILE_DIR = def.PROFILE_DIR;
export const getContext = def.getContext;
export const openDot = def.openDot;
export const sendAndStream = def.sendAndStream;
export const closeContext = closeAll;
