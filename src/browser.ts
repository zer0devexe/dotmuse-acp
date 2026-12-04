import { chromium, type BrowserContext, type Page } from "playwright";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { CHATGPT_URL, selectors } from "./selectors.js";
import { log } from "./log.js";

export const PROFILE_DIR =
  process.env.DOTS_PROFILE_DIR ?? path.join(os.homedir(), ".config", "dots-acp", "profile");
/** Optional: which Dot to open by its sidebar name. Unset = your default Dot (chatgpt.com/dots/home). */
export const DOTS_NAME = process.env.DOTS_NAME?.trim() || "";
export const DOTS_HOME_URL = "https://chatgpt.com/dots/home";
export const RESPONSE_TIMEOUT_MS = Number(process.env.DOTS_TIMEOUT_MS ?? 300_000);
// Headless Chromium gets a Cloudflare challenge on chatgpt.com, so default to headed.
const HEADLESS = process.env.DOTS_HEADLESS === "1";

let ctxPromise: Promise<BrowserContext> | null = null;

export async function getContext(headless = HEADLESS, visible = false): Promise<BrowserContext> {
  if (!ctxPromise) {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    ctxPromise = chromium.launchPersistentContext(PROFILE_DIR, {
      headless,
      viewport: { width: 1280, height: 900 },
      // Own window class so window managers can hide it (e.g. Hyprland special workspace).
      args: ["--disable-blink-features=AutomationControlled", ...(visible ? [] : ["--class=dots-acp"])],
    });
    ctxPromise.then((c) => c.on("close", () => (ctxPromise = null))).catch(() => (ctxPromise = null));
  }
  return ctxPromise;
}

export async function closeContext() {
  if (ctxPromise) await (await ctxPromise).close().catch(() => {});
  ctxPromise = null;
}

let dotPage: Promise<Page> | null = null;
/** Returns the warm Dot tab, opening it once per process. */
export function openDot(): Promise<Page> {
  if (!dotPage) {
    dotPage = openDotFresh();
    dotPage.then((p) => p.on("close", () => (dotPage = null))).catch(() => (dotPage = null));
  }
  return dotPage;
}

async function openDotFresh(): Promise<Page> {
  const ctx = await getContext();
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(CHATGPT_URL, { waitUntil: "domcontentloaded" });
  const composerOrLogin = await Promise.race([
    page.waitForSelector(selectors.composer, { timeout: 30_000 }).then(() => "composer"),
    page.waitForSelector(selectors.loginButton, { timeout: 30_000 }).then(() => "login"),
  ]).catch(() => "unknown");
  if (composerOrLogin === "login")
    throw new Error("No hay sesión de ChatGPT. Ejecuta `dots-acp login` primero.");

  if (process.env.DOTS_CONVERSATION_URL) {
    await page.goto(process.env.DOTS_CONVERSATION_URL, { waitUntil: "domcontentloaded" });
  } else if (!DOTS_NAME) {
    await page.goto(DOTS_HOME_URL, { waitUntil: "domcontentloaded" });
  } else {
    // The Dot entry is not always an <a>; fall back to any element with the exact name
    // (tolerating a trailing dot).
    const base = DOTS_NAME.replace(/\.$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
          return { id: `r${i}`, text: body.innerText ?? "" };
        });
    },
    { msg: selectors.assistantMessage, md: selectors.assistantMarkdown, self: selectors.userMessage, sent },
  );
}

/**
 * Sends `text` and streams the reply. `onDelta` receives incremental text.
 * Resolves when streaming ends, timeout, or abort.
 */
// All sessions share one Dot tab, so turns run one at a time.
let turnLock: Promise<unknown> = Promise.resolve();
export function sendAndStream(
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
  const seen = new Set<string>();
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
    const typed = ((await composer.innerText().catch(() => "")) ?? "").trim();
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
  // Dots may send several messages and pause between steps: wait for a quiet period.
  const quietMs = Number(process.env.DOTS_QUIET_MS ?? 3_000);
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
    const streaming = await page.locator(selectors.stopButton).first().isVisible().catch(() => false);
    if (emitted.size > 0 && !streaming && Date.now() - stableSince > quietMs) return "end_turn";
  }
  log("timeout esperando respuesta");
  return "end_turn";
}
