import { chromium, type BrowserContext, type Page } from "playwright";
import { DATA_DIR } from "./paths.js";
import path from "node:path";
import fs from "node:fs";
import { BACKEND, urlFor, selectorsFor, type Backend } from "./selectors.js";
import { log } from "./log.js";
import { ensurePrivateDir, escapeRegExp, writePrivateFile } from "./secure.js";

/** Optional: which Dot to open by its sidebar name. Unset = your default Dot (chatgpt.com/dots/home). */
export const DOTS_NAME = process.env.DOTS_NAME?.trim() || "";
export const DOTS_HOME_URL = "https://chatgpt.com/dots/home";
export const RESPONSE_TIMEOUT_MS = Number(process.env.DOTS_TIMEOUT_MS ?? 300_000);
// Headless Chromium gets a Cloudflare challenge on chatgpt.com, so default to headed.
const HEADLESS = process.env.DOTS_HEADLESS === "1";

/** File (0600, inside the 0700 profile) where the browser owner records its secret CDP WebSocket URL. */
const CDP_FILE = "dotmuse-cdp.json";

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

export type BackendApi = ReturnType<typeof createBackend>;

/** One browser (own profile, port and window class) driving one web chat. */
export function createBackend(kind: Backend) {
const IS_META = kind === "meta";
const CHATGPT_URL = urlFor(kind);
const selectors = selectorsFor(kind);
const PROFILE_DIR =
  (kind === BACKEND && process.env.DOTS_PROFILE_DIR) || path.join(DATA_DIR, IS_META ? "meta-profile" : "profile");

const CDP_PORT = (kind === BACKEND && Number(process.env.DOTS_CDP_PORT)) || (IS_META ? 9334 : 9333);
const WINDOW_CLASS = IS_META ? "jarvis-acp" : "dots-acp";
let ctxPromise: Promise<BrowserContext> | null = null;
/** True when attached to another process's browser: use our own tab and never close it. */
let sharedBrowser = false;

async function getContext(headless = HEADLESS, visible = false): Promise<BrowserContext> {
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

async function closeContext() {
  if (ctxPromise) {
    const ctx = await ctxPromise.catch(() => null);
    if (sharedBrowser) await ctx?.browser()?.close().catch(() => {}); // only disconnects
    else await ctx?.close().catch(() => {});
  }
  ctxPromise = null;
}

let dotPage: Promise<Page> | null = null;
/** Returns the warm Dot tab, opening it once per process. */
function openDot(): Promise<Page> {
  if (!dotPage) {
    dotPage = openDotFresh();
    dotPage.then((p) => p.on("close", () => (dotPage = null))).catch(() => (dotPage = null));
  }
  return dotPage;
}

async function openDotFresh(): Promise<Page> {
  const ctx = await getContext();
  // Reuse the site's tab if one is already open (shared browser), drop stray blank tabs.
  const site = new URL(CHATGPT_URL).hostname;
  const pages = ctx.pages();
  for (const p of pages) if (p.url() === "about:blank" && pages.length > 1) await p.close().catch(() => {});
  const page = ctx.pages().find((p) => { try { return new URL(p.url()).hostname === site; } catch { return false; } })
    ?? ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(CHATGPT_URL, { waitUntil: "domcontentloaded" });
  const composerOrLogin = await Promise.race([
    page.waitForSelector(selectors.composer, { timeout: 30_000 }).then(() => "composer"),
    page.waitForSelector(selectors.loginButton, { timeout: 30_000 }).then(() => "login"),
  ]).catch(() => "unknown");
  if (composerOrLogin === "login")
    throw new Error(`No hay sesión en ${CHATGPT_URL}. Ejecuta \`dots-acp login\`${IS_META ? " con DOTS_BACKEND=meta" : ""} primero.`);

  if ((kind === BACKEND && process.env.DOTS_CONVERSATION_URL)) {
    await page.goto(process.env.DOTS_CONVERSATION_URL!, { waitUntil: "domcontentloaded" });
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
 * Sends `text` and streams the reply. `onDelta` receives incremental text.
 * Resolves when streaming ends, timeout, or abort.
 */
// All sessions share one Dot tab, so turns run one at a time.
let turnLock: Promise<unknown> = Promise.resolve();
function sendAndStream(
  page: Page,
  text: string,
  onDelta: (chunk: string) => void,
  signal: AbortSignal,
): Promise<"end_turn" | "cancelled"> {
  const run = turnLock.then(() => (signal.aborted ? ("cancelled" as const) : sendAndStreamNow(page, text, onDelta, signal)));
  turnLock = run.catch(() => {});
  return run;
}

async function sendAndStreamNow(
  page: Page,
  text: string,
  onDelta: (chunk: string) => void,
  signal: AbortSignal,
): Promise<"end_turn" | "cancelled"> {
  // Let lazily-loaded history settle, then remember every message already on screen.
  // Wait for history to stop loading, then remember every Dot message already on screen:
  // only messages that appear after we send are part of this turn.
  let prevCount = -1;
  for (let i = 0; i < 15; i++) {
    const n = await page.locator(selectors.assistantMessage).count();
    if (n === prevCount && n > 0) break;
    prevCount = n;
    await page.waitForTimeout(400);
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
    await page.waitForTimeout(150);
  }

  const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
  // Dots often send a short "on it" message, run tools with no visible streaming, then send
  // the real answer. So after a message we wait a long quiet period before ending the turn.
  const quietMs = Number(process.env.DOTS_QUIET_MS ?? 20_000);
  // Once the Dots page's own "working" indicator has been seen, trust it: end shortly after it goes off.
  const settleMs = Number(process.env.DOTS_SETTLE_MS ?? 4_000);
  let sawBusy = false;
  const emitted = new Map<string, string>(); // message id -> text already sent
  let stableSince = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) {
      await page.locator(selectors.stopButton).first().click({ timeout: 2000 }).catch(() => {});
      return "cancelled";
    }
    await page.waitForTimeout(400);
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
    }
    const streaming = (await page.locator(selectors.stopButton).first().isVisible().catch(() => false))
      || (await busyAfter(page, text));
    if (streaming) { stableSince = Date.now(); sawBusy = true; }
    if (emitted.size > 0 && !streaming && Date.now() - stableSince > (sawBusy ? settleMs : quietMs)) {
      log(`fin de turno: ${emitted.size} mensaje(s) del Dot (indicador ${sawBusy ? "visto" : "no visto"})`);
      return "end_turn";
    }
  }
  log("timeout esperando respuesta");
  return "end_turn";
}

return { kind, PROFILE_DIR, getContext, closeContext, openDot, sendAndStream };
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
