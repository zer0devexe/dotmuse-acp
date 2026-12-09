import fs from "node:fs";
import { LOG_FILE } from "./paths.js";
import { chmodQuiet } from "./secure.js";
import { acquireFileLock } from "./sessions.js";

export const MAX_LOG_BYTES = 5 * 1024 * 1024;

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
  console.error("[dots-acp]", ...args);
  if (LOG_FILE === "0") return;
  const line = `${new Date().toISOString()} [${process.pid}] ${args.map(String).join(" ")}\n`;
  pending = write(line);
};
