import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";

/** DOTS_DEBUG=1 enables full (sensitive) logging and the last-prompt.txt dump. */
export const DEBUG = process.env.DOTS_DEBUG === "1";

/** chmod that never throws (Windows ignores most modes; some filesystems reject chmod). */
export function chmodQuiet(p: string, mode: number) {
  if (process.platform === "win32") return;
  try { fs.chmodSync(p, mode); } catch {}
}

const aclDone = new Set<string>();
/**
 * Windows equivalent of 0700: drop inherited ACLs and grant full control to the current user only
 * (files created inside inherit it). Best effort, once per directory per process.
 */
export function restrictWindowsAcl(dir: string) {
  if (process.platform !== "win32" || aclDone.has(dir)) return;
  aclDone.add(dir);
  const user = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (!user) return;
  try {
    execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "ignore", windowsHide: true });
  } catch {}
}

/** mkdir -p, then restrict to the owner (0700, or an owner-only ACL on Windows). */
export function ensurePrivateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodQuiet(dir, 0o700);
  restrictWindowsAcl(dir);
}

/** Write a file readable only by its owner (0600), also tightening an existing file. */
export function writePrivateFile(file: string, data: string) {
  fs.writeFileSync(file, data, { mode: 0o600 });
  chmodQuiet(file, 0o600);
}

/** Constant-time string comparison that does not leak the length either. */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y) && a.length === b.length;
}

/** Escape a string for literal use inside a RegExp. */
export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Short preview of possibly sensitive text: full only with DOTS_DEBUG=1. */
export function preview(s: string, n = 40): string {
  if (DEBUG) return JSON.stringify(s);
  return s.length <= n ? JSON.stringify(s) : `${JSON.stringify(s.slice(0, n))}… (+${s.length - n})`;
}
