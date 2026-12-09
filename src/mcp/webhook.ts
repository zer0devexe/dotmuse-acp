import { setTimeout as sleep } from "node:timers/promises";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const MAX_PAYLOAD = 256 * 1024;

/** Decode a "whsec_<base64>" secret; throws unless it decodes to 24-64 bytes. */
export function secretKey(secret: string): Buffer {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) throw new Error("secret must start with whsec_");
  const key = Buffer.from(secret.slice(6), "base64");
  if (key.length < 24 || key.length > 64) throw new Error("secret must decode to 24-64 bytes");
  return key;
}

/** Standard Webhooks signature: v1,<base64 HMAC-SHA256("{id}.{ts}.{body}")>. */
export function sign(secret: string, id: string, ts: number, body: string): string {
  return "v1," + createHmac("sha256", secretKey(secret)).update(`${id}.${ts}.${body}`).digest("base64");
}

/** Verify a Standard Webhooks signature; rejects non-integer timestamps and ones outside ±maxAgeSec (default 300) of now. */
export function verifySignature(secret: string, id: string, ts: string | number, body: string, header: string, opts?: { nowSec?: number; maxAgeSec?: number }): boolean {
  const numTs = typeof ts === "string" && !/^\d+$/.test(ts) ? NaN : Number(ts);
  if (!Number.isSafeInteger(numTs)) return false;
  const now = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAge = opts?.maxAgeSec ?? 300;
  if (Math.abs(now - numTs) > maxAge) return false;
  const expected = Buffer.from(sign(secret, id, numTs, body));
  return header.split(" ").some((s) => {
    const b = Buffer.from(s);
    return b.length === expected.length && timingSafeEqual(b, expected);
  });
}

export { safeEqual } from "../secure.js";
import { safeEqual } from "../secure.js";

export type PostResult = { ok: boolean; status: number; json?: any; error?: string };

export async function postSigned(url: string, secret: string, subId: string, id: string, body: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<PostResult> {
  if (Buffer.byteLength(body) > MAX_PAYLOAD) return { ok: false, status: 413, error: "payload too large" };
  const ts = Math.floor(Date.now() / 1000);
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, {
      method: "POST", redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(ts),
        "webhook-signature": sign(secret, id, ts, body), "x-mcp-subscription-id": subId,
      },
      body,
    });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch {}
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json };
  } catch (e: any) {
    return { ok: false, status: 0, error: e?.name === "TimeoutError" ? "timeout" : String(e?.message ?? e) };
  }
}

/** Callback verification handshake. Returns null on success or a reason. */
export async function verifyCallback(url: string, secret: string, subId: string, timeoutMs = 10_000): Promise<null | "challenge_failed" | "timeout"> {
  const challenge = randomBytes(24).toString("base64url");
  const r = await postSigned(url, secret, subId, "msg_verification_" + randomUUID(), JSON.stringify({ type: "verification", challenge }), timeoutMs);
  if (r.error === "timeout") return "timeout";
  if (!r.ok || typeof r.json?.challenge !== "string" || !safeEqual(r.json.challenge, challenge)) return "challenge_failed";
  return null;
}

/** Deliver with bounded exponential backoff; no retry on 410/413 or redirects. */
export async function deliver(url: string, secret: string, subId: string, body: string, eventId: string, attempts = 5, baseMs = 500, signal?: AbortSignal): Promise<PostResult> {
  let r: PostResult = { ok: false, status: 0 };
  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) break;
    r = await postSigned(url, secret, subId, eventId, body, undefined, signal);
    if (r.ok || r.status === 410 || r.status === 413 || (r.status >= 300 && r.status < 400)) return r;
    if (signal?.aborted) break;
    if (i < attempts - 1) {
      try { await sleep(baseMs * 2 ** i, undefined, { signal }); }
      catch (error) { if (!signal?.aborted) throw error; }
    }
  }
  return r;
}
