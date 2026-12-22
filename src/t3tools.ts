import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Read-only access to T3 Code chats for the Dot (browser transport).
 * The Dot can't call local tools, so it writes command lines (`T3> ...`) in its reply;
 * dots-acp runs them and sends the output back as the next message.
 */
export const T3_TOOLS_ENABLED = process.env.DOTS_T3_TOOLS !== "0";
const T3_BIN = process.env.DOTS_T3_BIN ?? path.join(os.homedir(), ".t3", "bin", "t3");
const STATE_DB =
  process.env.DOTS_T3_STATE_DB ??
  path.join(os.homedir(), ".local", "share", "t3code", "desktop-profile", "userdata", "statev2.sqlite");
export const MAX_TOOL_ROUNDS = Number(process.env.DOTS_T3_MAX_ROUNDS ?? 5);
const MAX_OUTPUT = Number(process.env.DOTS_T3_MAX_OUTPUT ?? 12_000);
const ID = /^[A-Za-z0-9:_-]{1,128}$/;

export const T3_TOOLS_INSTRUCTIONS = `[dots-acp] Tienes acceso de SOLO LECTURA a todos los chats de T3 Code. Para usarlo, escribe en tu respuesta una línea que empiece exactamente por "T3>" con uno de estos comandos (puedes poner varios, uno por línea):
T3> kitt                     (estado del supervisor K.I.T.T.)
T3> projects                 (lista los proyectos con su id)
T3> threads <projectId>      (lista los hilos de un proyecto)
T3> show <threadId> [n]      (estado y últimos n mensajes de un hilo; n por defecto 20)
Te devolveré el resultado en el siguiente mensaje. Cuando no necesites más datos, responde sin líneas "T3>".`;

export type ToolCall = { cmd: "kitt" } | { cmd: "projects" } | { cmd: "threads"; project: string } | { cmd: "show"; thread: string; n: number };

export function parseToolCalls(reply: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const line of reply.split("\n")) {
    const m = line.match(/^\s*`?T3>\s*(.+?)`?\s*$/);
    if (!m) continue;
    const [cmd, a, b] = m[1].trim().split(/\s+/);
    if (cmd === "kitt" && !a) calls.push({ cmd });
    else if (cmd === "projects") calls.push({ cmd });
    else if (cmd === "threads" && a && ID.test(a)) calls.push({ cmd, project: a });
    else if (cmd === "show" && a && ID.test(a)) {
      const n = Math.min(Math.max(Number(b) || 20, 1), 100);
      calls.push({ cmd, thread: a, n });
    }
  }
  return calls.slice(0, 5);
}

function run(file: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, signal }, (err, stdout, stderr) => {
      const out = (stdout || "") + (err ? `\n[error] ${(stderr || err.message).trim()}` : "");
      resolve(out.length > MAX_OUTPUT ? out.slice(0, MAX_OUTPUT) + "\n[...truncado]" : out.trim() || "(vacío)");
    });
  });
}

export async function runToolCall(c: ToolCall, signal: AbortSignal): Promise<string> {
  switch (c.cmd) {
    case "kitt": {
      try {
        const file = path.join(os.homedir(), ".local", "state", "kitt", "supervision.json");
        const status = JSON.parse(await readFile(file, { encoding: "utf8", signal }));
        const age = Date.now() - Date.parse(status.checkedAt);
        if (!Number.isFinite(age) || age < 0 || age > 120_000) {
          return "El estado de K.I.T.T. está desactualizado.";
        }
        return JSON.stringify(status).slice(0, MAX_OUTPUT);
      } catch {
        return "Estado del supervisor K.I.T.T. no disponible.";
      }
    }
    case "projects":
      return run(
        "sqlite3",
        [
          "-readonly",
          "-separator",
          "  ",
          `file:${STATE_DB}?mode=ro`,
          "select project_id, title, workspace_root from projection_projects where deleted_at is null and archived_at is null order by updated_at desc",
        ],
        signal,
      );
    case "threads":
      return run(T3_BIN, ["thread", "list", "--project", c.project], signal);
    case "show":
      return run(T3_BIN, ["thread", "show", "--messages", String(c.n), c.thread], signal);
  }
}

export async function toolResultsMessage(calls: ToolCall[], signal: AbortSignal): Promise<string> {
  const parts: string[] = [];
  for (const c of calls) {
    const label = c.cmd === "threads" ? `threads ${c.project}` : c.cmd === "show" ? `show ${c.thread} ${c.n}` : c.cmd;
    parts.push(`### T3> ${label}\n${await runToolCall(c, signal)}`);
  }
  return `[dots-acp] Resultado de tus comandos T3 (solo lectura):\n\n${parts.join("\n\n")}`;
}
