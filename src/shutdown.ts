import { setTimeout as delay } from "node:timers/promises";

/** Reads a positive millisecond value from the environment, falling back when unset or invalid. */
export function envMs(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647 ? n : fallback;
}

/** How long in-flight turns may keep running after SIGTERM/SIGINT before they are cancelled. */
export const SHUTDOWN_TIMEOUT_MS = envMs(process.env.DOTS_SHUTDOWN_TIMEOUT_MS, 10_000);

/**
 * Waits for `pending` to settle, at most `timeoutMs`. Returns true if everything settled in time.
 * Never rejects: shutdown must keep going whatever the pending work does.
 */
export async function drainWithTimeout(
  pending: Iterable<Promise<unknown>>,
  timeoutMs: number,
  deps: { sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<boolean> {
  const all = Promise.allSettled([...pending]).then(() => true);
  const sleep = deps.sleep ?? ((ms: number) => delay(ms, undefined, { ref: false }));
  return Promise.race([all, sleep(timeoutMs).then(() => false)]);
}

/** True for errors Playwright raises when the CDP connection to Chromium is lost. */
export function isCdpDisconnect(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected|Connection closed|WebSocket (is not open|closed)|Session closed|ECONNRESET|ECONNREFUSED/i.test(msg);
}

export type CdpRetryOptions = {
  /** Retries after the first attempt (default 3). */
  retries?: number;
  baseMs?: number;
  maxMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  onRetry?: (attempt: number, waitMs: number, error: unknown) => void;
  /** Return false to rethrow instead of retrying (e.g. reply text was already streamed). */
  canRetry?: (error: unknown) => boolean;
};

/** Exponential backoff with full jitter capped at `maxMs`. `random` is injectable for tests. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + random() * ceiling / 2);
}

/** Runs `attempt`, retrying with backoff while it fails because the CDP connection dropped. */
export async function withCdpRetry<T>(attempt: (n: number) => Promise<T>, o: CdpRetryOptions = {}): Promise<T> {
  const retries = o.retries ?? envMs(process.env.DOTS_CDP_RETRIES, 3);
  const baseMs = o.baseMs ?? 500, maxMs = o.maxMs ?? 8_000;
  const sleep = o.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }));
  for (let n = 1; ; n++) {
    try {
      return await attempt(n);
    } catch (error) {
      if (n > retries || o.signal?.aborted || !isCdpDisconnect(error) || (o.canRetry && !o.canRetry(error))) throw error;
      const wait = backoffMs(n, baseMs, maxMs);
      o.onRetry?.(n, wait, error);
      try { await sleep(wait, o.signal); } catch { throw error; }
    }
  }
}
