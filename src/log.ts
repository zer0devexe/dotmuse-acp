import fs from "node:fs";
import { homedir } from "node:os";
import { format } from "node:util";
import { LOG_FILE } from "./paths.js";
import { chmodQuiet, escapeRegExp, DEBUG, preview } from "./secure.js";
import { acquireFileLock, isConversationUrl } from "./sessions.js";

export const MAX_LOG_BYTES = 5 * 1024 * 1024;

const REDACTED = "<redacted>";
const CHAT_ROUTE = /\/(?:c|chats?|threads?|conversations?|share)\/([^/]+)/i;
const CHAT_QUERY_KEYS = ["chat", "chatId", "thread", "threadId", "conversation", "conversationId", "id"];

function redactUrl(value: string) {
  try {
    const url = new URL(value);
    const pathId = CHAT_ROUTE.exec(url.pathname)?.[1];
    const hashId = CHAT_ROUTE.exec(url.hash)?.[1];
    const chatHost = /(?:^|\.)(?:chatgpt\.com|muse\.ai)$/i.test(url.hostname)
      || (process.env.DOTS_URL && isConversationUrl(value, process.env.DOTS_URL));
    if (pathId || hashId || (chatHost && isConversationUrl(value, url.origin))) {
      const queryId = CHAT_QUERY_KEYS.map((key) => url.searchParams.get(key)).find(Boolean);
      const id = pathId ?? hashId ?? queryId ?? (url.hash.slice(1) || url.pathname.split("/").filter(Boolean).at(-1));
      // Leave at least one character hidden, including for short identifiers.
      return id ? `${url.host}/${id.slice(0, Math.min(8, id.length - 1))}…` : url.host;
    }
  } catch {
    // Invalid URLs can still contain a credential handled by the text rules below.
  }
  return value;
}

export function redactLog(message: string): string {
  message = message.replace(/https?:\/\/[^\s"'<>]+/gi, redactUrl);
  for (const token of [process.env.DOTS_MCP_TOKEN, process.env.DOTS_IPC_TOKEN]) {
    if (token) message = message.replaceAll(token, REDACTED);
  }
  message = message.replace(
    /(\b(?:authorization|(?:set-)?cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi,
    (_match, key: string) => key + REDACTED,
  );
  message = message.replace(
    /(\b(?:dots[-_]?(?:mcp|ipc)[-_]?token|(?:x-)?(?:mcp|ipc|tool)[-_]?token|access_token|token)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;\]}&"'<>]+)/gi,
    (_match, key: string) => key + REDACTED,
  );
  message = message.replace(/\bBearer\s+[^\s,;\]}&"'<>]+/gi, `Bearer ${REDACTED}`);
  message = message.replace(/(https?:\/\/[^\s/?#"'<>()]+\/mcp\/)[^\s/?#,;\]}&"'<>]+/gi, `$1${REDACTED}`);
  message = message.replace(/(\/mcp\/)[\w%-]{24,}/gi, `$1${REDACTED}`);

  const home = homedir();
  if (home.length > 1) {
    const variants = new Set([home, home.replaceAll("\\", "/"), home.replaceAll("\\", "\\\\")]);
    for (const variant of variants) {
      const pattern = new RegExp(`(file:///?|^|[^\\w./\\\\-])${escapeRegExp(variant)}(?=$|[/\\\\\\s"'\`:;,)}\\]])`, process.platform === "win32" ? "gi" : "g");
      message = message.replace(pattern, "$1~");
    }
  }
  return message;
}

export function logPrompt(summary: string, prompt: string) {
  log(DEBUG ? `${summary}: ${preview(redactLog(prompt))}` : summary);
}

export function createFileLogger(file: string, maxBytes = MAX_LOG_BYTES) {
  let pending = Promise.resolve();
  const marker = "…\n";
  const markerBytes = Buffer.byteLength(marker);

  return (line: string): Promise<void> => {
    if (file === "0") return pending;
    // Serialize the size check, rotation and append across ACP processes and the MCP daemon.
    pending = pending.then(async () => {
      const unlock = await acquireFileLock(`${file}.lock`, AbortSignal.timeout(1000));
      if (!unlock) return;
      try {
        const bytes = Buffer.from(line);
        const record = bytes.length > maxBytes
          ? Buffer.from(new TextDecoder().decode(bytes.subarray(0, maxBytes - markerBytes), { stream: true }) + marker)
          : bytes;
        const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
        if (size > 0 && size + record.length > maxBytes) {
          chmodQuiet(file, 0o600);
          fs.renameSync(file, `${file}.1`);
        }
        fs.appendFileSync(file, record, { mode: 0o600 });
        chmodQuiet(file, 0o600);
      } finally {
        unlock();
      }
    }).catch(() => {});
    return pending;
  };
}

const write = createFileLogger(LOG_FILE);
let pending = Promise.resolve();
export const flushLog = () => pending;

// stdout is the ACP channel. Log to stderr and, unless disabled, to a private local file.
export const log = (...args: unknown[]) => {
  const timestamp = new Date().toISOString();
  if (process.env.DOTS_LOG_FORMAT === "json") {
    let message = redactLog(format("[dots-acp]", ...args).slice("[dots-acp] ".length));
    let record = JSON.stringify({ timestamp, pid: process.pid, message });
    // Keep an oversized record valid JSON across file rotation.
    while (Buffer.byteLength(record) + 1 > MAX_LOG_BYTES) {
      message = message.slice(0, Math.floor(message.length / 2)) + "…";
      record = JSON.stringify({ timestamp, pid: process.pid, message });
    }
    process.stderr.write(record + "\n");
    pending = write(record + "\n");
    return;
  }
  console.error(redactLog(format("[dots-acp]", ...args)));
  if (LOG_FILE === "0") return;
  const line = `${timestamp} [${process.pid}] ${redactLog(args.map(String).join(" "))}\n`;
  pending = write(line);
};
