import type { BrowserContext, Page } from "playwright";
import { DATA_DIR, browserProfileDir, browserCdpPort } from "./paths.js";
import fs from "node:fs";
import path from "node:path";
import { BACKEND, urlFor, selectorsFor, type Backend } from "./selectors.js";
import { log } from "./log.js";
import { escapeRegExp } from "./secure.js";
import { attachSharedBrowser, type SharedBrowserHandle } from "./shared-browser.js";
import { messageAlreadySent, sendWithCdpRetry, type SendResume } from "./shutdown.js";
export { UNCERTAIN_SEND, type SendResume } from "./shutdown.js";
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
/** Reload a silent tab once after this long without a reply or indicator (see stallReloadMs). */
export const DEFAULT_STALL_RELOAD_MS = 45_000;
export const DEFAULT_MCP_TOOL_QUIET_MS = 20_000;

/** Host plus a truncated thread id, never the full conversation URL (for logs). */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
    return last ? `${u.host} …${last.slice(0, 8)}` : u.host;
  } catch {
    return "url?";
  }
}

export function parseMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Turn timeout: env DOTS_TIMEOUT_MS wins, then config.json {"timeoutMs": n}, then 5 min. */
function configTimeoutMs(): string | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.timeoutMs;
    return v === undefined ? undefined : String(v);
  } catch { return undefined; }
}

export const RESPONSE_TIMEOUT_MS = parseMs(process.env.DOTS_TIMEOUT_MS ?? configTimeoutMs(), 300_000);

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
/** Known tool names recognized when upgrading an untagged JSON code block to ```tool. */
const KNOWN_TOOL_NAMES = [
  "list_dir",
  "read_file",
  "search",
  "write_file",
  "edit_file",
  "run",
  "gh",
  "delegate",
  "delegate_status",
];

/**
 * A rendered code block can grow before its synthetic closing fence, even if a link card
 * or another block already follows it. Hold the fenced suffix until the reply settles.
 */
export function safeStreamingPrefix(text: string): string {
  const opening = /^[ \t]*(?:`{3,}[^`\n]*|~{3,}[^\n]*)$/m.exec(text);
  const prefix = opening ? text.slice(0, opening.index).trimEnd() : text;
  // Muse can paint a code card's language header ("tool") or a partial fence before the
  // <pre> mounts; hold that trailing line back so it never gets glued to the real fence.
  const header =
    /(?:^|\n)[ \t]*(?:tool|json|bash|sh|shell|zsh|js|jsx|javascript|ts|tsx|typescript|py|python|html|css|scss|sql|yaml|yml|md|markdown|txt|text|xml|diff|patch|c|cpp|cs|go|rust|rs|java|kt|rb|php|toml|ini|env|`{1,2}|~{1,2})[ \t]*$/i.exec(
      prefix.trimEnd(),
    );
  return header ? prefix.trimEnd().slice(0, header.index).trimEnd() : prefix;
}

/**
 * Computes what to stream next given what was already emitted. Never throws: if the reply was
 * rewritten after part of it was sent, streaming pauses and, on flush, the complete final text is
 * appended (separated by a blank line) so the user sees the complete correction.
 */
export function nextStreamChunk(emitted: string, target: string, flush: boolean): { chunk: string; emitted: string } {
  if (target.startsWith(emitted)) return { chunk: target.slice(emitted.length), emitted: target };
  if (!flush || !target.trim()) return { chunk: "", emitted };
  return { chunk: (emitted ? "\n\n" : "") + target, emitted: target };
}

export type ExtractRepliesArgs = {
  msg: string;
  md: string;
  surrogate: string;
  self: string;
  sent: string;
  toolNames: string[];
};

/**
 * Self-contained DOM extractor executed inside `page.evaluate`.
 * Serializes assistant messages after our latest sent message while preserving `<pre>` and block
 * `<code>` elements literally as fenced code blocks using raw `textContent` (not `innerText`).
 * IMPORTANT: Must not reference any outer module bindings (Playwright serializes `fn.toString()`).
 */
export function extractRepliesInPage({
  msg,
  md,
  surrogate,
  self,
  sent,
  toolNames,
}: ExtractRepliesArgs): { id: string; text: string }[] {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const want = norm(sent).slice(0, 200);
  const mine = Array.from(document.querySelectorAll(self)).filter((e) =>
    norm((e as HTMLElement).innerText ?? e.textContent ?? "").includes(want),
  );
  const anchor = mine[mine.length - 1];
  if (!anchor) return [];

  const toolNameRe = new RegExp(
    '^\\s*(?:\\[\\s*)?\\{\\s*"name"\\s*:\\s*"(?:' + toolNames.join("|") + ')"',
  );
  const looksLikeToolPayload = (raw: string): boolean => {
    if (toolNameRe.test(raw)) return true;
    if (!/^\s*[{\[]/.test(raw) || !/"name"\s*:/.test(raw)) return false;
    try {
      const value = JSON.parse(raw);
      const first = Array.isArray(value) ? value[0] : value;
      return toolNames.includes(first?.name);
    } catch {
      return false;
    }
  };
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);
  const INLINE_TAGS = new Set([
    "SPAN", "STRONG", "EM", "B", "I", "U", "S", "DEL", "INS", "A", "CODE",
    "SMALL", "SUB", "SUP", "MARK", "ABBR", "TIME", "Q", "CITE", "KBD", "VAR", "SAMP",
  ]);
  const LANG_TOKEN_RE = /^[a-z][a-z0-9_+-]{0,19}$/i;
  const COPY_WORD_RE = /^(copy|copied|copy code)$/i;

  const tagOf = (el: Element): string => (el.tagName || "").toUpperCase();

  const langFromEl = (el: Element | null): string => {
    if (!el) return "";
    const cls = typeof (el as HTMLElement).className === "string"
      ? (el as HTMLElement).className
      : (el.getAttribute?.("class") ?? "");
    const m = cls.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
    if (m) return m[1].toLowerCase();
    const attr = el.getAttribute?.("data-language") || el.getAttribute?.("data-lang") || "";
    if (LANG_TOKEN_RE.test(attr.trim())) return attr.trim().toLowerCase();
    return "";
  };

  const isSoleContentChild = (el: Element): boolean => {
    const parent = el.parentNode;
    if (!parent) return true;
    for (const sib of Array.from(parent.childNodes)) {
      if (sib === el) continue;
      if (sib.nodeType === 3) {
        if ((sib.textContent ?? "").trim() !== "") return false;
      } else if (sib.nodeType === 1) {
        const sTag = tagOf(sib as Element);
        if (!SKIP_TAGS.has(sTag) && sTag !== "BUTTON") return false;
      }
    }
    return true;
  };

  const isBlockCode = (el: Element): boolean => {
    const tag = tagOf(el);
    if (tag === "PRE") return true;
    if (tag !== "CODE") return false;
    if (langFromEl(el)) return true;
    const raw = el.textContent ?? "";
    if (raw.includes("\n")) return true;
    if (typeof getComputedStyle === "function") {
      try {
        const display = getComputedStyle(el)?.display;
        if (display === "block" || display === "grid" || display === "flex") return true;
      } catch {}
    }
    if (looksLikeToolPayload(raw) && isSoleContentChild(el)) return true;
    return false;
  };

  const serializeCodeBlock = (el: Element, fallbackLang = ""): string => {
    const isPre = tagOf(el) === "PRE";
    let codeEl: Element | null = isPre ? null : el;
    if (isPre) {
      const codes = Array.from(el.querySelectorAll("code"));
      if (codes.length === 1) {
        codeEl = codes[0];
      } else if (codes.length > 1) {
        const top = codes.filter((c) => !codes.some((o) => o !== c && o.contains?.(c)));
        if (top.length === 1) codeEl = top[0];
      }
    }
    let raw = (codeEl ? codeEl.textContent : el.textContent) ?? "";
    raw = raw.replace(/\r\n/g, "\n").replace(/\n$/, "");

    let lang = langFromEl(codeEl) || langFromEl(el);
    if (!lang && isPre && codeEl) {
      for (const c of Array.from(el.querySelectorAll("span, div, p"))) {
        if (c === codeEl || c.contains?.(codeEl) || codeEl.contains?.(c)) continue;
        if (c.closest?.("button") || c.querySelector?.("button")) continue;
        const t = (c.textContent ?? "").trim();
        if (LANG_TOKEN_RE.test(t) && !COPY_WORD_RE.test(t)) {
          lang = t.toLowerCase();
          break;
        }
      }
    }
    if (!lang && fallbackLang) lang = fallbackLang;
    if (lang === "tool" || ((!lang || lang === "json") && looksLikeToolPayload(raw))) lang = "tool";
    let fence = "```";
    for (const line of raw.split("\n")) {
      const closing = /^\s*(`{3,})\s*$/.exec(line);
      if (closing && closing[1].length >= fence.length) fence = "`".repeat(closing[1].length + 1);
    }
    return fence + lang + "\n" + raw + "\n" + fence;
  };

  const nonButtonText = (el: Element): string => {
    let acc = "";
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) acc += child.textContent ?? "";
      else if (child.nodeType === 1) {
        const ce = child as Element;
        const t = tagOf(ce);
        if (t === "BUTTON" || SKIP_TAGS.has(t)) continue;
        acc += nonButtonText(ce);
      }
    }
    return acc.trim();
  };

  const serializeRoot = (root: Element, skipNode: Element | null, skipChrome: boolean): string => {
    const isSkipped = (el: Element): boolean => {
      if (skipNode && (el === skipNode || skipNode.contains?.(el))) return true;
      const t = tagOf(el);
      if (SKIP_TAGS.has(t)) return true;
      if (skipChrome) {
        if (t === "BUTTON") return true;
        const role = (el.getAttribute?.("role") || "").toLowerCase();
        if (role === "toolbar" || role === "menu") return true;
        if (surrogate && el.matches?.(surrogate)) return true;
      }
      return false;
    };

    const isInsideSkipped = (el: Element, stopAt: Element): boolean => {
      let cur: Node | null = el;
      while (cur && cur !== stopAt) {
        if (cur.nodeType === 1 && isSkipped(cur as Element)) return true;
        cur = cur.parentNode;
      }
      return false;
    };

    const hasBlockCode = (el: Element): boolean => {
      if (isSkipped(el)) return false;
      if (isBlockCode(el)) return true;
      for (const p of Array.from(el.querySelectorAll("pre"))) {
        if (!isInsideSkipped(p, el)) return true;
      }
      for (const c of Array.from(el.querySelectorAll("code"))) {
        if (!isInsideSkipped(c, el) && isBlockCode(c)) return true;
      }
      return false;
    };

    const readPlainText = (el: Element): string => {
      if (
        skipChrome &&
        (el.querySelector?.("button, [role='toolbar'], [role='menu']") ||
          (skipNode && el.contains?.(skipNode)))
      ) {
        const parts: string[] = [];
        const collect = (n: Node) => {
          if (n.nodeType === 3) {
            parts.push(n.textContent ?? "");
            return;
          }
          if (n.nodeType !== 1) return;
          const ce = n as Element;
          if (isSkipped(ce)) return;
          const h = ce as HTMLElement;
          if (
            !ce.querySelector?.("button, [role='toolbar'], [role='menu']") &&
            !(skipNode && ce.contains?.(skipNode))
          ) {
            parts.push(h.innerText !== undefined ? h.innerText : (ce.textContent ?? ""));
            return;
          }
          for (const ch of Array.from(ce.childNodes)) collect(ch);
        };
        for (const ch of Array.from(el.childNodes)) collect(ch);
        return parts.join("").trim();
      }
      const h = el as HTMLElement;
      return (h.innerText !== undefined ? h.innerText : (el.textContent ?? "")).trim();
    };

    // Fast path: no block code anywhere and no skipped surrogate -> preserve exact innerText behavior.
    if (!skipNode && !skipChrome && !hasBlockCode(root)) {
      const h = root as HTMLElement;
      return h.innerText !== undefined ? h.innerText : (root.textContent ?? "");
    }

    const out: string[] = [];

    const walk = (el: Element, pendingLang: { value: string }): void => {
      if (isSkipped(el)) return;
      if (isBlockCode(el)) {
        out.push(serializeCodeBlock(el, pendingLang.value));
        pendingLang.value = "";
        return;
      }
      if (!hasBlockCode(el)) {
        const t = readPlainText(el);
        if (t) {
          out.push(t);
          pendingLang.value = "";
        }
        return;
      }

      let inlineBuf = "";
      const flushInline = () => {
        const t = inlineBuf.trim();
        if (t) {
          out.push(t);
          pendingLang.value = "";
        }
        inlineBuf = "";
      };

      const children = Array.from(el.childNodes);
      for (let idx = 0; idx < children.length; idx++) {
        const child = children[idx];
        if (child.nodeType === 3) {
          inlineBuf += child.textContent ?? "";
          continue;
        }
        if (child.nodeType !== 1) continue;
        const ce = child as Element;
        if (isSkipped(ce)) continue;
        const cTag = tagOf(ce);

        if (cTag === "BR") {
          inlineBuf += "\n";
          continue;
        }

        if (isBlockCode(ce)) {
          flushInline();
          out.push(serializeCodeBlock(ce, pendingLang.value));
          pendingLang.value = "";
          continue;
        }

        const childHasCode = hasBlockCode(ce);
        if (!childHasCode && INLINE_TAGS.has(cTag)) {
          const h = ce as HTMLElement;
          inlineBuf += h.innerText !== undefined ? h.innerText : (ce.textContent ?? "");
          continue;
        }

        flushInline();

        // Detect code-card header bar right before a code block inside the same wrapper
        // (e.g. `<div><span>python</span><button>Copy</button></div><pre>...</pre>`).
        if (!childHasCode && (cTag === "BUTTON" || ce.querySelector?.("button"))) {
          const nextBlockHasCode = children.slice(idx + 1).some(
            (n) => n.nodeType === 1 && !isSkipped(n as Element) && hasBlockCode(n as Element),
          );
          if (nextBlockHasCode) {
            const label = nonButtonText(ce);
            if (!label || COPY_WORD_RE.test(label)) continue;
            if (LANG_TOKEN_RE.test(label)) {
              pendingLang.value = label.toLowerCase();
              continue;
            }
          }
        }

        if (childHasCode) {
          walk(ce, pendingLang);
        } else {
          const t = readPlainText(ce);
          if (t) {
            out.push(t);
            pendingLang.value = "";
          }
        }
      }
      flushInline();
    };

    walk(root, { value: "" });
    return out.join("\n\n");
  };

  const hasAnyBlockCode = (container: Element, exclude: Element | null): boolean => {
    const excluded = (n: Element): boolean =>
      Boolean(exclude && (n === exclude || exclude.contains?.(n)));
    for (const p of Array.from(container.querySelectorAll("pre"))) {
      if (!excluded(p)) return true;
    }
    for (const c of Array.from(container.querySelectorAll("code"))) {
      if (!excluded(c) && isBlockCode(c)) return true;
    }
    return false;
  };

  // Link cards ("GI github.com github.com") lose their URL in innerText: put the href back as markdown.
  const keepLinks = (el: Element, text: string): string => {
    // Keep replacements confined to prose, even when a link label also appears in a tool payload.
    const parts = text.split(
      /(^ {0,3}(`{3,})[^`\n]*\n[\s\S]*?\n {0,3}\2`*[ \t]*(?=\n|$)|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?\n {0,3}\3~*[ \t]*(?=\n|$))/m,
    );
    const prose = parts.filter((_, i) => i % 4 === 0);
    const seenHref = new Set<string>();
    const extra: string[] = [];
    for (const a of Array.from(el.querySelectorAll("a[href]"))) {
      if (a.closest?.("pre, code, button, [role='toolbar'], [role='menu']")) continue;
      let href = (a as HTMLAnchorElement).href || a.getAttribute("href") || "";
      // Muse wraps outbound links in Meta's redirector (l.meta.ai/?u=<url>&h=...): keep the target.
      try {
        const u = new URL(href);
        const target = u.searchParams.get("u");
        if (target && /^(l\.meta\.ai|l\.facebook\.com|lm\.facebook\.com|l\.instagram\.com)$/i.test(u.hostname)) {
          // Only absolute http(s) targets without control characters or whitespace; normalize via URL.
          if (/^https?:\/\//i.test(target) && !/[\u0000-\u0020\u007f-\u009f]/.test(target)) {
            const t = new URL(target);
            if ((t.protocol === "http:" || t.protocol === "https:") && t.hostname) href = t.href;
          }
        }
      } catch {}
      if (!/^https?:\/\//i.test(href) || seenHref.has(href)) continue;
      seenHref.add(href);
      if (prose.some((part) => part.includes(href))) continue;
      const raw = ((a as HTMLElement).innerText ?? a.textContent ?? "").trim();
      let host = "";
      try { host = new URL(href).hostname.replace(/^www\./, ""); } catch {}
      const words = raw.split(/\s+/).filter(Boolean);
      const isCard = !raw || (host !== "" && raw.includes(host) && words.length > 1) || /\n/.test(raw);
      // Markdown link destination: percent-encode delimiters that would end or nest it.
      const dest = href.replace(/[()<>\\\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
      const repl = isCard ? href : `[${raw}](${dest})`;
      if (raw) {
        const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
        const lead = /^[\p{L}\p{N}_]/u.test(raw) ? "(?<![\\p{L}\\p{N}_])" : "";
        const trail = /[\p{L}\p{N}_]$/u.test(raw) ? "(?![\\p{L}\\p{N}_])" : "";
        const re = new RegExp(`${lead}${escaped}${trail}`, "u");
        const i = prose.findIndex((part) => re.test(part));
        if (i !== -1) { prose[i] = prose[i].replace(re, () => repl); continue; }
      }
      extra.push(raw && raw !== href && !isCard ? `[${raw}](${dest})` : href);
    }
    text = parts.map((part, i) => i % 4 === 0 ? prose[i / 4] : i % 4 === 1 ? part : "").join("");
    return extra.length ? `${text.trimEnd()}\n\n${extra.join("\n")}` : text;
  };

  return Array.from(document.querySelectorAll(msg))
    .filter((el) => anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
    .map((el, i) => {
      const matched = md ? (el.querySelector(md) as HTMLElement | null) : null;
      let text: string;
      if (
        matched &&
        surrogate &&
        matched.matches?.(surrogate) &&
        !hasAnyBlockCode(matched, null) &&
        hasAnyBlockCode(el, matched)
      ) {
        text = serializeRoot(el, matched, true);
      } else {
        const body = matched ?? (el as HTMLElement);
        text = serializeRoot(body, null, false);
      }
      return {
        id: el.getAttribute("data-message-id") || `r${i}`,
        text: keepLinks(el, text.replace(/^\s*(?:Assistant message|Mensaje del asistente):\s*/i, "")),
      };
    });
}

// Headless Chromium gets a Cloudflare challenge on chatgpt.com, so default to headed.
const HEADLESS = process.env.DOTS_HEADLESS !== "0"; // oculto por defecto: no roba foco ni ratón
const VIEWPORT = { width: 1280, height: 900 };

/** Cross-process lockfile (0600, inside the 0700 profile) serializing full turns on a shared chat tab. */
const TURN_LOCK_FILE_NAME = "dotmuse-turn.lock";

export { ownBrowserWsUrl } from "./shared-browser.js";

export type SendOptions = {
  /** Final DOM text for consumers that need the settled reply independently of streamed deltas. */
  onFinalReply?: (reply: string) => void;
  /** Optional MCP tool activity signal for this session (active call count + last call timestamp). */
  toolActivity?: (refresh?: boolean) => Promise<ToolActivity> | ToolActivity;
  /**
   * CDP-retry bookkeeping shared across attempts of one send. The first attempt records how many
   * copies of the message were in the thread before sending; a recovering attempt recounts them
   * in the same thread and only resends if the message is not there.
   */
  resume?: SendResume;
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
  /** How long to wait for the new-chat button to render after the composer is ready (UI hydration). */
  newChatButtonWaitMs?: number;
  /**
   * Opt-in: a URL that opens a blank new chat, tried when no new-chat button is found
   * (DOTS_MUSE_NEW_CHAT_URL for Muse, e.g. "https://muse.ai/" if its home page is always a fresh chat).
   */
  newChatUrl?: string;
  lockPollMs?: number;
  responseTimeoutMs?: number;
  quietMs?: number;
  settleMs?: number;
  continuationMs?: number;
  mcpToolQuietMs?: number;
  pollIntervalMs?: number;
  /**
   * With no reply and no working indicator this long after sending, reload the tab once to re-read the
   * thread from the server. Muse can stop painting a new chat's first reply after it swaps the URL from
   * /thread/new to /thread/<uuid>, although the server already answered (DOTS_STALL_RELOAD_MS).
   */
  stallReloadMs?: number;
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
  ?? browserProfileDir(dataDir, kind, kind === BACKEND ? process.env.DOTS_PROFILE_DIR : undefined);
const PINNED_URL = opts?.pinnedUrl !== undefined
  ? opts.pinnedUrl
  : (kind === BACKEND ? process.env.DOTS_CONVERSATION_URL : undefined);
const TURN_LOCK_FILE = path.join(PROFILE_DIR, TURN_LOCK_FILE_NAME);
const supportsNewChat = Boolean(selectors.newChatButton) && !PINNED_URL;
const newChatSettleMs = opts?.newChatSettleMs ?? 4_000;
// Muse renders the side panel (and its "+") ~1 s after the composer: checking once right away misses it.
const newChatButtonWaitMs = opts?.newChatButtonWaitMs ?? parseMs(process.env.DOTS_NEW_CHAT_WAIT_MS, 5_000);
const newChatUrl = opts?.newChatUrl !== undefined ? opts.newChatUrl : (IS_META ? process.env.DOTS_MUSE_NEW_CHAT_URL?.trim() || "" : "");

const CDP_PORT = browserCdpPort(kind, kind === BACKEND ? process.env.DOTS_CDP_PORT : undefined);
const WINDOW_CLASS = IS_META ? "muse-acp" : "dots-acp";
const conversations = new ConversationStore(dataDir);
const sharedTracker = new SharedSessionTracker(PROFILE_DIR);
const turnLocks = new KeyedLock();

let ctxPromise: Promise<BrowserContext> | null = null;
let handle: SharedBrowserHandle | null = null;
/** True when attached to a browser this process did not launch: don't navigate tabs it did not open. */
let sharedBrowser = false;

/**
 * Attaches (over CDP) to the profile's shared browser, launching it as an independent process if
 * nobody has. The browser outlives this process while other dots-acp processes use it.
 */
async function getContext(headless = HEADLESS, visible = false): Promise<BrowserContext> {
  if (opts?.getContext) return opts.getContext();
  if (!ctxPromise) {
    const p = attachSharedBrowser({ profileDir: PROFILE_DIR, port: CDP_PORT, windowClass: WINDOW_CLASS, headless, visible })
      .then((h) => {
        handle = h;
        sharedBrowser = !h.launched;
        h.browser.on("disconnected", () => {
          if (handle === h) handle = null;
          if (ctxPromise === p) ctxPromise = null;
        });
        // Same fixed layout as the old persistent context, whatever size the window manager gives the window.
        const fixViewport = (pg: Page) => void pg.setViewportSize(VIEWPORT).catch(() => {});
        h.context.pages().forEach(fixViewport);
        h.context.on("page", fixViewport);
        return h.context;
      });
    ctxPromise = p;
    p.catch(() => { if (ctxPromise === p) ctxPromise = null; });
  }
  return ctxPromise;
}

const sessionEntries = new Map<string, SessionEntry>();
const claimedPages = new WeakSet<Page>();
const isolatedPages = new WeakSet<Page>();
let dotPage: Promise<Page> | null = null;

async function closeContext() {
  // Close all isolated tabs we created; the browser and every other tab stay for the other processes.
  for (const entry of sessionEntries.values()) {
    if (entry.isolated && entry.page && !entry.page.isClosed()) {
      await entry.page.close().catch(() => {});
    }
  }
  sessionEntries.clear();
  dotPage = null;
  if (ctxPromise) await ctxPromise.catch(() => null);
  const h = handle;
  handle = null;
  ctxPromise = null;
  await h?.release();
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

/** Like countConversationMessages but returns null when any selector read fails (never a fake zero). */
async function countConversationMessagesStrict(page: Page): Promise<number | null> {
  try {
    const u = await page.locator(selectors.userMessage).count();
    const a = await page.locator(selectors.assistantMessage).count();
    return u + a;
  } catch {
    return null;
  }
}

/** One-line diagnostic of what the page shows when the new-chat button cannot be found. */
async function describeNewChatState(page: Page, exact: string): Promise<string> {
  const vp = page.viewportSize?.();
  const count = async (sel: string) => sel ? await page.locator(sel.replace(/:visible$/, "")).count().catch(() => -1) : -1;
  const inner = await page.evaluate?.(() => `${innerWidth}x${innerHeight}`).catch(() => "?") ?? "?";
  let where = "?";
  try {
    const u = new URL(page.url());
    where = `${u.origin} ruta=${isConversationUrl(u.href, CHATGPT_URL) ? "conversación" : u.pathname === "/" ? "inicio" : "otra"}`;
  } catch {}
  return `origen=${where} viewport=${vp ? `${vp.width}x${vp.height}` : inner} ` +
    `exacto_en_dom=${await count(exact)} toggle_visible=${selectors.sidebarToggle ? await page.locator(selectors.sidebarToggle).first().isVisible().catch(() => false) : "n/a"}`;
}

/** Resolves with `p`, or with false as soon as `signal` aborts (the underlying wait is abandoned). */
function untilAborted(p: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(false);
  let onAbort!: () => void;
  const aborted = new Promise<boolean>((r) => { onAbort = () => r(false); signal.addEventListener("abort", onAbort, { once: true }); });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Waits `ms` but resolves at once when `signal` aborts. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

const CANCELLED = { ok: false, reason: "cancelled" } as const;

/** Tries to start a brand-new isolated chat in `page` (e.g. Muse side chat). */
async function tryStartNewChat(page: Page, signal?: AbortSignal): Promise<{ ok: boolean; reason?: string }> {
  if (!selectors.newChatButton && !newChatUrl) return { ok: false, reason: "unsupported" };
  if (signal?.aborted) return CANCELLED;
  const beforeUrl = page.url();
  const beforeMsgs = await countConversationMessages(page);

  // The exact, verified control first, on its own: in a comma list Playwright follows DOM order.
  const exact = (selectors as { newChatButtonExact?: string }).newChatButtonExact || "";
  const pick = async () => {
    if (exact) {
      const btn = page.locator(exact).first();
      if (await btn.isVisible().catch(() => false)) return btn;
    }
    const btn = page.locator(selectors.newChatButton || "dots-acp-no-new-chat-button").first();
    return selectors.newChatButton && await btn.isVisible().catch(() => false) ? btn : null;
  };
  let newChatBtn = await pick();
  // The button appears after hydration, not with the composer: poll for it before giving up.
  if (!newChatBtn && selectors.newChatButton) {
    const deadline = Date.now() + newChatButtonWaitMs;
    while (!signal?.aborted && !(newChatBtn = await pick()) && Date.now() < deadline) await abortableDelay(150, signal);
  }
  if (signal?.aborted) return CANCELLED;
  if (!newChatBtn && selectors.newChatButton && selectors.sidebarToggle) {
    const toggle = page.locator(selectors.sidebarToggle).first();
    // Re-check after the visibility read: a cancel during that await must not still click.
    if (await toggle.isVisible().catch(() => false) && !signal?.aborted) {
      await toggle.click({ timeout: 2_000 }).catch(() => {});
      const deadline = Date.now() + 2_000;
      while (!signal?.aborted && !(newChatBtn = await pick()) && Date.now() < deadline) await abortableDelay(100, signal);
    }
  }
  if (signal?.aborted) return CANCELLED;
  const visible = Boolean(newChatBtn);
  if (!visible) {
    log(`botón de chat nuevo no visible tras ${newChatButtonWaitMs} ms: ${await describeNewChatState(page, exact)}`);
    if (signal?.aborted) return CANCELLED;
    if (await tryNewChatShortcut(page, beforeUrl, beforeMsgs, signal)) return { ok: true };
    if (signal?.aborted) return CANCELLED;
    return newChatUrl ? openNewChatUrl(page) : { ok: false, reason: "no_button" };
  }

  if (signal?.aborted) return CANCELLED;
  try {
    await newChatBtn!.click({ timeout: 5_000 });
  } catch {
    return { ok: false, reason: "click_failed" };
  }
  // Some "+" buttons open a create menu (chat, note, task...) first.
  if (selectors.newChatMenuItem) {
    const item = page.locator(selectors.newChatMenuItem).first();
    if (await item.waitFor({ state: "visible", timeout: 1_500 }).then(() => true, () => false) && !signal?.aborted) {
      await item.click({ timeout: 3_000 }).catch(() => {});
    }
  }

  // Same strict check as the shortcut: a visible button does not prove the chat is independent.
  if (await confirmIsolatedChat(page, beforeUrl, signal)) return { ok: true };
  return signal?.aborted ? CANCELLED : { ok: false, reason: "unchanged" };
}

/**
 * Fallback when no button is visible: press `selectors.newChatShortcut` and accept it only if the
 * page visibly moved to a new chat (new conversation URL, or a non-empty chat emptied).
 */
async function tryNewChatShortcut(page: Page, beforeUrl: string, beforeMsgs: number, signal?: AbortSignal): Promise<boolean> {
  const key = (selectors as { newChatShortcut?: string }).newChatShortcut;
  if (!key || beforeMsgs === 0 || signal?.aborted) return false; // an empty page gives nothing to verify against
  try {
    await page.locator(selectors.composer).first().click({ timeout: 2_000 }).catch(() => {});
    if (signal?.aborted) return false;
    await page.keyboard.press(key);
  } catch {
    return false;
  }
  return confirmIsolatedChat(page, beforeUrl, signal);
}

/**
 * Accepts the page as a brand-new chat only if it moved (new conversation URL or an empty history),
 * shows its composer and stays readable and empty for the whole settle time (fail closed).
 */
async function confirmIsolatedChat(page: Page, beforeUrl: string, signal?: AbortSignal): Promise<boolean> {
  let deadline = Date.now() + newChatSettleMs;
  let moved = false;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const url = page.url();
    if (url !== beforeUrl && isConversationUrl(url, CHATGPT_URL)) {
      moved = true;
      break;
    }
    const n = await countConversationMessagesStrict(page);
    if (n === null) return false; // a failed read is not an empty chat
    if (n === 0) {
      moved = true;
      break;
    }
    await abortableDelay(100, signal);
  }
  if (!moved || signal?.aborted) return false;
  // Fail closed: the new chat must show its composer and stay empty for the whole settle time
  // (a transient zero count while the old history loads is not a new chat).
  const composer = await untilAborted(page.waitForSelector(selectors.composer, { timeout: 15_000 }).then(() => true, () => false), signal);
  if (!composer || signal?.aborted) return false;
  deadline = Date.now() + newChatSettleMs;
  do {
    if (signal?.aborted || (await countConversationMessagesStrict(page)) !== 0) return false;
    await abortableDelay(100, signal);
  } while (Date.now() < deadline);
  if (signal?.aborted) return false;
  // Last check when the wait closes: still readable and still empty.
  return (await countConversationMessagesStrict(page)) === 0;
}

/**
 * Opt-in fallback: navigate to `newChatUrl` and accept it as a new chat only if it shows the composer
 * and no message for the whole settle time (messages that load late mean it is the shared conversation).
 */
async function openNewChatUrl(page: Page): Promise<{ ok: boolean; reason?: string }> {
  try {
    await page.goto(newChatUrl, { waitUntil: "domcontentloaded" });
  } catch {
    return { ok: false, reason: "new_chat_url_failed" };
  }
  if ((await waitComposerOrLogin(page)) !== "composer") return { ok: false, reason: "new_chat_url_no_composer" };
  const deadline = Date.now() + newChatSettleMs;
  do {
    if ((await countConversationMessages(page)) > 0) return { ok: false, reason: "new_chat_url_not_empty" };
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  return { ok: true };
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

    const started = await tryStartNewChat(page, signal);
    if (started.reason === "cancelled") {
      // Cancelled mid-wait: no click, no fallback; free the tab for the next turn.
      claimedPages.delete(page);
      return null;
    }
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
    } else {
      await page.close().catch(() => {});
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
  claimedPages.add(page);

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

/**
 * Focuses the composer. A plain click can time out when something (an overlay, a toast) covers it,
 * so dismiss the overlay and focus the editor directly.
 */
async function focusComposer(page: Page, composer: ReturnType<Page["locator"]>): Promise<void> {
  try { await composer.click({ timeout: 5_000 }); return; } catch (e: any) {
    log(`click en el composer falló (${String(e?.message ?? e).split("\n")[0]}); uso fallback`);
  }
  try { await page.keyboard.press("Escape"); } catch {}
  await composer.focus({ timeout: 3_000 });
}

/** Stable id of the conversation the tab shows (its URL path), or undefined if it is not a conversation. */
function threadIdOf(url: string): string | undefined {
  if (!isConversationUrl(url, CHATGPT_URL)) return undefined;
  return new URL(url).pathname.replace(/\/+$/, "");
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
  return page.evaluate(extractRepliesInPage, {
    msg: selectors.assistantMessage,
    md: selectors.assistantMarkdown,
    surrogate: selectors.assistantSurrogate,
    self: selectors.userMessage,
    sent,
    toolNames: KNOWN_TOOL_NAMES,
  });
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
  // Wait for history to stop loading, then remember every Dot message already on screen:
  // only messages that appear after we send are part of this turn.
  let prevCount = -1;
  let zeroCount = 0;
  for (let i = 0; i < 15; i++) {
    if (signal.aborted) return "cancelled";
    const n = await page.locator(selectors.assistantMessage).count();
    if (n === prevCount && n > 0) break;
    if (n === 0 && ++zeroCount >= 3) break;
    if (n > 0) zeroCount = 0;
    prevCount = n;
    await page.waitForTimeout(pollIntervalMs);
    if (signal.aborted) return "cancelled";
  }
  const seen = new Set<string>(await page.evaluate(
    (msg) => Array.from(document.querySelectorAll(msg)).map((el, i) => el.getAttribute("data-message-id") || `old${i}`),
    selectors.assistantMessage,
  ));
  const mineBefore = await countMine(page, text);
  const resume = sendOpts?.resume;
  let alreadySent = false;
  if (resume?.recovering && resume.mineBefore !== undefined) {
    alreadySent = await messageAlreadySent(
      async () => {
        const mine = await countMine(page, text);
        // The UI can hydrate in batches. Only a new copy proves delivery.
        return { threadId: threadIdOf(page.url()), loaded: mine > resume.mineBefore!, mine };
      },
      { mineBefore: resume.mineBefore, threadId: resume.threadId },
    );
    if (alreadySent) {
      // Replies already under our message belong to this turn: do not treat them as history.
      for (const m of await repliesAfter(page, text)) seen.delete(m.id);
      log("CDP recuperado: el mensaje ya estaba en el chat; se reanuda la lectura sin reenviarlo.");
    }
  }
  // Type, making sure the text actually landed (the page may still be hydrating).
  const composer = page.locator(selectors.composer).first();
  const send = page.locator(selectors.sendButton).first();
  const typeAndSend = async (before: number, canSend?: () => Promise<boolean>): Promise<boolean> => {
    const ready = async () => !signal.aborted && (!canSend || await canSend()) && !signal.aborted;
    for (let attempt = 0; attempt <= 20; attempt++) {
      if (signal.aborted) return false;
      await focusComposer(page, composer);
      if (signal.aborted) return false;
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Delete");
      await page.keyboard.insertText(text);
      const enabled = await send.isEnabled({ timeout: 0 }).catch(() => false);
      const typed = await composer.evaluate((e) => {
        const editor = e as HTMLElement & { value?: string };
        return editor.value ?? editor.innerText ?? "";
      }).catch(() => "");
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const matches = norm(typed) !== "" && norm(typed) === norm(text);
      if (matches && (enabled || attempt >= 3)) {
        if (!(await ready())) return false;
        if (enabled) {
          try {
            await send.click({ timeout: 5_000 });
            return true;
          } catch (e: any) {
            if ((await countMine(page, text)) > before) return true;
            if (signal.aborted) return false;
            log(`click en enviar falló (${String(e?.message ?? e).split("\n")[0]}); pulso Enter`);
            await focusComposer(page, composer);
          }
        }
        if (enabled && !(await ready())) return false;
        await page.keyboard.press("Enter");
        return true;
      }
      await page.waitForTimeout(250);
    }
    throw new Error("No pude escribir en el chat del Dot.");
  };
  const waitForSent = async (before: number, error: string): Promise<boolean> => {
    const sentDeadline = Date.now() + 10_000;
    while (!signal.aborted) {
      if ((await countMine(page, text)) > before) return !signal.aborted;
      if (Date.now() > sentDeadline) throw new Error(error);
      await page.waitForTimeout(Math.min(150, pollIntervalMs));
    }
    return false;
  };
  if (!alreadySent && resume) { resume.mineBefore = mineBefore; resume.threadId = threadIdOf(page.url()); }
  if (!alreadySent && (!(await typeAndSend(mineBefore)) || !(await waitForSent(mineBefore, "El mensaje no apareció en el chat del Dot.")))) {
    return "cancelled";
  }
  // A new chat only gets its conversation URL once the message lands: record the thread it went to.
  if (!alreadySent && resume) resume.threadId = threadIdOf(page.url());
  const sentAt = Date.now();
  const stallReloadMs = opts?.stallReloadMs ?? parseMs(process.env.DOTS_STALL_RELOAD_MS, DEFAULT_STALL_RELOAD_MS);
  let reloaded = false;
  // An early (stall) reload that could not read the tab back blocks any later resend.
  let earlyUnread = false;
  // Only Muse (meta) stops painting a new chat's first reply; ChatGPT/Dot never reload.
  const canReload = IS_META;
  // Re-read the thread from the server once. Returns "ok" if our message is visible afterwards (the
  // anchor for replies), "unread" if the tab could not be read back, or "aborted" on cancellation.
  const reloadView = async (why: string): Promise<"ok" | "unread" | "aborted"> => {
    reloaded = true;
    if (signal.aborted) return "aborted";
    log(`${why}: recargo la pestaña para releer el hilo (${redactUrl(page.url())})`);
    const aborted = new Promise<"aborted">((resolve) => {
      if (signal.aborted) resolve("aborted");
      else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    const reload = (async () => {
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      if (signal.aborted) return "aborted" as const;
      await page.waitForSelector(selectors.composer, { timeout: 15_000 }).catch(() => {});
      for (let i = 0; i < 20 && !signal.aborted; i++) {
        if ((await countMine(page, text).catch(() => 0)) > 0) return "ok" as const;
        await page.waitForTimeout(Math.min(250, pollIntervalMs));
      }
      return signal.aborted ? "aborted" as const : "unread" as const;
    })();
    return Promise.race([reload, aborted]);
  };

  const responseTimeoutMs = opts?.responseTimeoutMs ?? parseMs(process.env.DOTS_TIMEOUT_MS, RESPONSE_TIMEOUT_MS);
  let deadline = Date.now() + responseTimeoutMs;
  let resent = false;
  let retryChecked = false;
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
  const latest = new Map<string, string>();
  const slotKeys: string[] = [];
  let emitted = "";
  let stableSince = 0;

  const emit = (target: string, flush: boolean) => {
    const next = nextStreamChunk(emitted, target, flush);
    if (flush && next.chunk && !target.startsWith(emitted)) {
      log("la respuesta cambió después de empezar a enviarse; emito la versión final completa");
    }
    if (next.chunk) onDelta(next.chunk);
    emitted = next.emitted;
  };

  const newReplies = async () => (await repliesAfter(page, text)).filter((m) => !seen.has(m.id) && m.text.trim());
  const finish = async () => {
    const reply = (await newReplies()).map((message) => message.text).join("\n\n");
    if (signal.aborted) return "cancelled";
    emit(reply, true);
    sendOpts?.onFinalReply?.(reply);
    return "end_turn";
  };
  const isStreaming = async () =>
    (await page.locator(selectors.stopButton).first().isVisible().catch(() => false)) || (await busyAfter(page, text));
  for (;;) {
    if (signal.aborted) {
      await page.locator(selectors.stopButton).first().click({ timeout: 2000 }).catch(() => {});
      return "cancelled";
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await page.waitForTimeout(Math.min(remaining, pollIntervalMs));
    if (signal.aborted) {
      await page.locator(selectors.stopButton).first().click({ timeout: 2000 }).catch(() => {});
      return "cancelled";
    }
    const fresh = await newReplies();
    for (let idx = 0; idx < fresh.length; idx++) {
      const m = fresh[idx];
      const prevKey = slotKeys[idx];
      if (prevKey && prevKey !== m.id && /^r\d+$/.test(prevKey) && !latest.has(m.id)) {
        const prevVal = latest.get(prevKey);
        const entries = [...latest.entries()];
        latest.clear();
        for (const [k, v] of entries) {
          latest.set(k === prevKey ? m.id : k, k === prevKey ? m.text : v);
        }
        slotKeys[idx] = m.id;
        if (prevVal !== m.text) stableSince = Date.now();
      } else {
        if (!slotKeys[idx] || !latest.has(slotKeys[idx])) {
          slotKeys[idx] = m.id;
        }
        if (latest.get(m.id) !== m.text) {
          latest.set(m.id, m.text);
          stableSince = Date.now();
        }
      }
      lastMessageText = m.text;
    }
    emit(safeStreamingPrefix([...latest.values()].join("\n\n")), false);
    const streaming = await isStreaming();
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

    if (canReload && !reloaded && latest.size === 0 && !sawBusy && !streaming && !mcpBusy && now - sentAt >= stallReloadMs && now < deadline) {
      if (signal.aborted) continue;
      if ((await reloadView("sin respuesta ni indicador")) === "unread") earlyUnread = true;
      continue;
    }

    if (latest.size > 0 && !streaming && !mcpBusy) {
      const looksPending = looksLikePendingReply(lastMessageText);
      const baseWaitMs = sawBusy ? settleMs : quietMs;
      const requiredWaitMs = looksPending ? Math.max(baseWaitMs, continuationMs) : baseWaitMs;
      const quietSince = Math.max(stableSince, busyEndedAt);
      if (now - quietSince >= requiredWaitMs) {
        if (sendOpts?.toolActivity) {
          lastToolRefreshAt = Date.now();
          const confirmed = await sendOpts.toolActivity(true);
          if (confirmed.activeCalls > 0 || confirmed.lastCallAt !== null) sawMcpTool = true;
          if (isMcpBusy(confirmed, Date.now()) && Date.now() < deadline) continue;
          mcpBusy = isMcpBusy(confirmed, Date.now());
        }
        if (signal.aborted) continue;
        if (!mcpBusy) {
          const reason = await finish();
          if (reason === "cancelled") return reason;
          log(
            `fin de turno: ${latest.size} mensaje(s) del Dot ` +
            `(indicador ${sawBusy ? "visto" : "no visto"}` +
            `${looksPending ? ", espera extendida" : ""}` +
            `${sawMcpTool ? ", MCP usado" : ""})`,
          );
          return "end_turn";
        }
      }
    }

    if (signal.aborted) continue;
    if (Date.now() < deadline) continue;
    const timeoutError = `timeout esperando respuesta del asistente (${Math.round(responseTimeoutMs / 1000)} s${resent ? ", reenviado una vez" : ""})`;
    const activityAtDeadline = await sendOpts?.toolActivity?.(true);
    if (signal.aborted) continue;
    if (streaming || (activityAtDeadline && isMcpBusy(activityAtDeadline, Date.now()))) throw new Error(timeoutError);
    if (latest.size > 0) {
      log("timeout esperando respuesta (devuelvo lo recibido)");
      return finish();
    }
    if (retryChecked) throw new Error(timeoutError);
    // The stall reload already failed to read the thread back: no proof the reply is missing.
    if (earlyUnread) throw new Error(`${timeoutError}; no se pudo releer la pestaña tras recargar`);
    if (canReload && !reloaded) {
      // The reply may already exist server-side; re-check the whole turn state before resending.
      const state = await reloadView("timeout sin respuesta visible");
      if (state === "aborted" || signal.aborted) continue;
      // A tab we could not read back is not proof of a missing reply: never resend on that basis.
      if (state === "unread") throw new Error(`${timeoutError}; no se pudo releer la pestaña tras recargar`);
      const activityAfter = await sendOpts?.toolActivity?.(true);
      if (signal.aborted) continue;
      if ((await newReplies()).length || (await isStreaming()) || (activityAfter && isMcpBusy(activityAfter, Date.now()))) {
        deadline = Date.now() + responseTimeoutMs;
        continue;
      }
    }
    retryChecked = true;

    const mineBeforeResend = await countMine(page, text);
    const sent = await typeAndSend(mineBeforeResend, async () => {
      const activity = await sendOpts?.toolActivity?.(true);
      return !(activity && isMcpBusy(activity, Date.now())) &&
        !(await isStreaming()) && !(await newReplies()).length;
    });
    if (signal.aborted) return "cancelled";
    if (sent) {
      resent = true;
      log("timeout esperando respuesta; reenvié el mensaje una vez");
      if (!(await waitForSent(mineBeforeResend, "timeout esperando respuesta y el reenvío no apareció en el chat."))) return "cancelled";
      sawBusy = false;
      wasStreaming = false;
      busyEndedAt = 0;
    }
    // A reply may have appeared while preparing the resend. Collect it under the original anchor.
    deadline = Date.now() + responseTimeoutMs;
  }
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
    let current = page;
    return await fn({
      isolated: false,
      url: page.url(),
      send: (text, onDelta, sig, sendOpts) => sendWithCdpRetry(sig, onDelta, async (delta, n, resume) => {
        if (n > 1) current = await openDot();
        return sendRaw(current, text, delta, sig, { ...sendOpts, resume });
      }),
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
      const page: Page = entry.page;
      return await fn({
        isolated: true,
        url: page.url(),
        send: async (text, onDelta, sig, sendOpts) => {
          let current = page;
          const res = await sendWithCdpRetry(sig, onDelta, async (delta, n, resume) => {
            if (n > 1) {
              const reopened = await openSessionConversation(sessionId, sig);
              if (!reopened?.page) throw new Error("Browser has been closed: no se pudo reabrir la conversación tras perder CDP.");
              current = reopened.page;
            }
            return sendRaw(current, text, delta, sig, { ...sendOpts, resume });
          });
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
