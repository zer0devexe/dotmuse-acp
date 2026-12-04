import fs from "node:fs";
import { LOG_FILE as file } from "./paths.js";
import path from "node:path";
import { chmodQuiet, ensurePrivateDir } from "./secure.js";

// stdout is the ACP channel: log to stderr, plus a local file for debugging
// Override the file with DOTS_LOG_FILE or disable it with DOTS_LOG_FILE=0.
// The file is created 0600 (owner only). Callers keep sensitive content out unless DOTS_DEBUG=1.
let prepared = false;

export const log = (...a: unknown[]) => {
  console.error("[dots-acp]", ...a);
  if (file === "0") return;
  try {
    const line = `${new Date().toISOString()} [${process.pid}] ${a.map((x) => (typeof x === "string" ? x : String(x))).join(" ")}\n`;
    if (!prepared) {
      ensurePrivateDir(path.dirname(file));
      fs.appendFileSync(file, "", { mode: 0o600 });
      chmodQuiet(file, 0o600);
      prepared = true;
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {}
};
