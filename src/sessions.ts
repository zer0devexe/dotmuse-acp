import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Backend } from "./selectors.js";
import { ensurePrivateDir, writePrivateFile } from "./secure.js";

/**
 * In-process FIFO mutex keyed by resource (e.g. a shared backend or a single session).
 * Waiters can abort via AbortSignal without blocking subsequent waiters.
 */
export class KeyedLock {
  private tails = new Map<string, Promise<unknown>>();

  async acquire(key: string, signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return null;
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const next = prev.then(() => mine);
    this.tails.set(key, next);

    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      release();
      void next.finally(() => {
        if (this.tails.get(key) === next) this.tails.delete(key);
      });
    };

    if (!signal) {
      await prev;
      return done;
    }

    const ok = await new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      prev.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted);
      });
    });

    if (!ok) {
      done();
      return null;
    }
    return done;
  }

  async withLock<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T | null> {
    const release = await this.acquire(key, signal);
    if (!release) return null;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

type LockPayload = { pid: number; token: string; ts: number };
const activeFileLocks = new Set<{ lockPath: string; token: string }>();
let exitHookRegistered = false;

function readLockPayload(lockPath: string): LockPayload | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (parsed && typeof parsed.pid === "number" && typeof parsed.token === "string") return parsed as LockPayload;
    return null;
  } catch {
    return null;
  }
}

function unlinkIfTokenMatches(lockPath: string, token: string) {
  const cur = readLockPayload(lockPath);
  if (cur && cur.token === token) {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const item of activeFileLocks) unlinkIfTokenMatches(item.lockPath, item.token);
    activeFileLocks.clear();
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM means the process exists, just owned by another user.
    return e?.code === "EPERM";
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Cross-process advisory lockfile using atomic O_CREAT|O_EXCL.
 * Serializes full turns when multiple dots-acp processes share one browser tab.
 */
export async function acquireFileLock(
  lockPath: string,
  signal?: AbortSignal,
  opts: { pollMs?: number; corruptAgeMs?: number } = {},
): Promise<(() => void) | null> {
  const pollMs = opts.pollMs ?? 50;
  const corruptAgeMs = opts.corruptAgeMs ?? 5_000;
  ensurePrivateDir(path.dirname(lockPath));
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });

  while (!signal?.aborted) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      fd = null;
      const entry = { lockPath, token };
      activeFileLocks.add(entry);
      registerExitHook();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeFileLocks.delete(entry);
        unlinkIfTokenMatches(lockPath, token);
      };
    } catch (e: any) {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      if (e?.code !== "EEXIST") throw e;

      // Check whether an existing lockfile belongs to a dead process or is stale/corrupt.
      const info = readLockPayload(lockPath);
      if (info) {
        if (!isPidAlive(info.pid)) {
          unlinkIfTokenMatches(lockPath, info.token);
          continue;
        }
      } else {
        let st: fs.Stats;
        try {
          st = fs.statSync(lockPath);
        } catch {
          // Lockfile disappeared between open and stat: retry immediately.
          continue;
        }
        if (st.isDirectory()) throw new Error(`El lockfile ${lockPath} es un directorio`, { cause: e });
        if (Date.now() - st.mtimeMs >= corruptAgeMs) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch (unlinkErr: any) {
            if (unlinkErr?.code === "ENOENT") continue;
          }
        }
      }

      const ok = await sleepAbortable(pollMs, signal);
      if (!ok) return null;
    }
  }
  return null;
}

/** Atomic private JSON write (0600 temp file + rename). */
function writePrivateJsonAtomic(filePath: string, data: unknown) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writePrivateFile(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * True when `url` is a distinct same-origin conversation URL (not blank, auth/login,
 * or the bare home/landing page).
 */
export function isConversationUrl(url: string, baseUrl: string): boolean {
  try {
    const u = new URL(url);
    const base = new URL(baseUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (u.hostname !== base.hostname) return false;
    const p = u.pathname.replace(/\/+$/, "") || "/";
    const basePath = base.pathname.replace(/\/+$/, "") || "/";
    if (/^\/(auth|login|signin|sign-in|oauth|signup|join)(\/|$)/i.test(p)) return false;
    const hasHashRoute = Boolean(u.hash && u.hash !== "#" && u.hash !== "#/");
    if (p === basePath && !u.search && !hasHashRoute) return false;
    if (/^\/(home|new|dots\/home|(?:thread|threads|chat|chats)\/new)$/i.test(p) && !u.search && !hasHashRoute) return false;
    return true;
  } catch {
    return false;
  }
}

type ConversationRecord = { url: string; updatedAt: number };
const MAX_STORED_CONVERSATIONS = 500;

/**
 * Persists (backend, sessionId) -> conversation URL in a private JSON file (0600)
 * so session/load and session/resume reopen the exact web conversation.
 */
export class ConversationStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "conversations.json");
  }

  private key(backend: Backend, sessionId: string) {
    return `${backend}:${sessionId}`;
  }

  private readAll(): Record<string, ConversationRecord> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
    return {};
  }

  get(backend: Backend, sessionId: string): string | undefined {
    const rec = this.readAll()[this.key(backend, sessionId)];
    return typeof rec?.url === "string" && rec.url ? rec.url : undefined;
  }

  set(backend: Backend, sessionId: string, url: string): void {
    const all = this.readAll();
    all[this.key(backend, sessionId)] = { url, updatedAt: Date.now() };
    const entries = Object.entries(all);
    if (entries.length > MAX_STORED_CONVERSATIONS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      writePrivateJsonAtomic(this.filePath, Object.fromEntries(entries.slice(0, MAX_STORED_CONVERSATIONS)));
      return;
    }
    writePrivateJsonAtomic(this.filePath, all);
  }

  delete(backend: Backend, sessionId: string): void {
    const all = this.readAll();
    const k = this.key(backend, sessionId);
    if (!(k in all)) return;
    delete all[k];
    writePrivateJsonAtomic(this.filePath, all);
  }
}

type SharedSessionRecord = { sessionId: string; cwd: string; updatedAt: number };

/**
 * Tracks the last ACP session + project directory that wrote to a shared web conversation
 * (e.g. ChatGPT Dot), persisted inside the backend's profile dir so multiple processes see switches.
 */
export class SharedSessionTracker {
  readonly filePath: string;

  constructor(profileDir: string) {
    this.filePath = path.join(profileDir, "dotmuse-last-session.json");
  }

  read(): SharedSessionRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed.sessionId === "string" && typeof parsed.cwd === "string") {
        return parsed as SharedSessionRecord;
      }
    } catch {}
    return null;
  }

  didSwitch(sessionId: string, cwd: string): boolean {
    const prev = this.read();
    return prev !== null && (prev.sessionId !== sessionId || prev.cwd !== cwd);
  }

  record(sessionId: string, cwd: string): void {
    writePrivateJsonAtomic(this.filePath, { sessionId, cwd, updatedAt: Date.now() });
  }
}
