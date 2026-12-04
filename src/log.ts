import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// stdout is the ACP channel: log to stderr, plus a local file for debugging
// (~/.config/dots-acp/dots-acp.log, override with DOTS_LOG_FILE, disable with DOTS_LOG_FILE=0).
const file = process.env.DOTS_LOG_FILE ?? path.join(os.homedir(), ".config", "dots-acp", "dots-acp.log");

export const log = (...a: unknown[]) => {
  console.error("[dots-acp]", ...a);
  if (file === "0") return;
  try {
    const line = `${new Date().toISOString()} [${process.pid}] ${a.map((x) => (typeof x === "string" ? x : String(x))).join(" ")}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  } catch {}
};
