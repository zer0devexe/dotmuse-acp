// Gives Dot and Muse tools over the user's project and GitHub.
// Neither web chat can call tools natively, so the assistant writes ```tool {json}``` blocks,
// dots-acp runs them in the session's working directory and sends the results back.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export const TOOLS_ENABLED = process.env.DOTS_TOOLS !== "0";
export const MAX_TOOL_STEPS = Number(process.env.DOTS_MAX_TOOL_STEPS ?? 25);
const MAX_OUTPUT = Number(process.env.DOTS_TOOL_OUTPUT_CHARS ?? 12_000);
const CMD_TIMEOUT_MS = Number(process.env.DOTS_TOOL_TIMEOUT_MS ?? 120_000);

export type ToolCall = { name: string; [k: string]: unknown };
export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "other";

export function toolInstructions(cwd: string): string {
  return `[dots-acp] Ahora trabajas como agente de programación en mi ordenador, dentro del proyecto ${cwd}.
Puedes usar herramientas. Para usar una, escribe un bloque así (puedes poner varios en un mensaje):

\`\`\`tool
{"name": "read_file", "path": "src/index.ts"}
\`\`\`

Herramientas (las rutas son relativas al proyecto):
- list_dir {"path"}: lista una carpeta.
- read_file {"path", "offset"?, "limit"?}: lee un archivo (offset/limit en líneas).
- search {"pattern", "path"?}: busca texto (regex) en el proyecto.
- write_file {"path", "content"}: crea o sobrescribe un archivo.
- edit_file {"path", "old", "new"}: reemplaza un fragmento exacto que aparece una sola vez.
- run {"command"}: ejecuta un comando de shell en el proyecto (git, pnpm, tests...).
- gh {"args": [...]}: GitHub CLI con mi cuenta, p. ej. {"name":"gh","args":["pr","list"]}, ["issue","view","12"], ["repo","list"], ["pr","create","--title","...","--body","..."].

Yo ejecuto los bloques y te respondo con los resultados. Las acciones que cambian cosas me piden permiso antes.
Cuando termines, responde sin ningún bloque tool. No inventes resultados: espera siempre a que te los mande.`;
}

/** Extracts ```tool {json}``` blocks from an assistant reply. */
export function parseToolCalls(text: string): { calls: ToolCall[]; errors: string[] } {
  const calls: ToolCall[] = [];
  const errors: string[] = [];
  const re = /```\s*tool[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text))) {
    const body = m[1].trim();
    try {
      const v = JSON.parse(body);
      for (const c of Array.isArray(v) ? v : [v])
        if (c && typeof c.name === "string") calls.push(c); else errors.push(`bloque sin "name": ${body.slice(0, 200)}`);
    } catch (e: any) {
      errors.push(`JSON inválido (${e.message}): ${body.slice(0, 200)}`);
    }
  }
  return { calls, errors };
}

const READ_ONLY_GH = new Set(["view", "list", "status", "diff", "checks", "search", "browse"]);
export function toolKind(c: ToolCall): ToolKind {
  switch (c.name) {
    case "list_dir": case "read_file": return "read";
    case "search": return "search";
    case "write_file": case "edit_file": return "edit";
    case "gh": return ghReadOnly(c) ? "fetch" : "execute";
    default: return "execute";
  }
}
function ghReadOnly(c: ToolCall): boolean {
  const a = Array.isArray(c.args) ? c.args.map(String) : [];
  if (a[0] === "auth" || a[0] === "api" || a[0] === "secret" || a[0] === "ssh-key" || a[0] === "gpg-key") return false;
  if (a[0] === "search") return true;
  return a.length >= 2 && READ_ONLY_GH.has(a[1]);
}
/** Whether a call needs the user's approval. */
export const needsPermission = (c: ToolCall) => !["read", "search", "fetch"].includes(toolKind(c));

export function toolTitle(c: ToolCall): string {
  const s = (v: unknown) => String(v ?? "");
  switch (c.name) {
    case "run": return `run: ${s(c.command).slice(0, 120)}`;
    case "gh": return `gh ${(Array.isArray(c.args) ? c.args.map(String).join(" ") : "").slice(0, 120)}`;
    case "search": return `search: ${s(c.pattern)}`;
    default: return `${c.name}: ${s(c.path || ".")}`;
  }
}

/** Resolves a path inside the project; refuses anything that escapes it (also through symlinks). */
export function resolveInside(cwd: string, p: unknown): string {
  const root = fs.realpathSync(cwd);
  const target = path.resolve(root, String(p ?? "."));
  let real = target;
  // For files not created yet, check the closest existing parent.
  let probe = target;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  real = path.join(fs.realpathSync(probe), path.relative(probe, target));
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`ruta fuera del proyecto: ${p}`);
  return real;
}

const cap = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n… [recortado, ${s.length - MAX_OUTPUT} caracteres más]` : s);

function exec(cmd: string, args: string[], cwd: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const add = (d: Buffer) => { if (out.length < MAX_OUTPUT * 2) out += d.toString(); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const t = setTimeout(() => child.kill("SIGTERM"), CMD_TIMEOUT_MS);
    child.on("error", (e) => { clearTimeout(t); resolve(`error: ${e.message}`); });
    child.on("close", (code) => { clearTimeout(t); resolve(`${out.trimEnd()}\n[exit ${code ?? "killed"}]`); });
  });
}

export async function runTool(c: ToolCall, cwd: string, signal: AbortSignal): Promise<string> {
  try {
    switch (c.name) {
      case "list_dir": {
        const dir = resolveInside(cwd, c.path);
        return cap(fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .map((e) => e.name + (e.isDirectory() ? "/" : "")).sort().join("\n") || "(vacía)");
      }
      case "read_file": {
        const lines = fs.readFileSync(resolveInside(cwd, c.path), "utf8").split("\n");
        const off = Math.max(0, Number(c.offset ?? 1) - 1);
        const lim = Number(c.limit ?? 400);
        const out = lines.slice(off, off + lim).map((l, i) => `${off + i + 1}\t${l}`).join("\n");
        return cap(out + (off + lim < lines.length ? `\n… [${lines.length} líneas en total; usa offset para seguir]` : ""));
      }
      case "search": {
        const where = resolveInside(cwd, c.path);
        return cap(await exec("rg", ["-n", "--no-heading", "-m", "50", "--", String(c.pattern ?? ""), where], cwd, signal)
          .then((r) => r.startsWith("error:") ? exec("grep", ["-rnE", "--exclude-dir=node_modules", "--exclude-dir=.git", "--", String(c.pattern ?? ""), where], cwd, signal) : r));
      }
      case "write_file": {
        const f = resolveInside(cwd, c.path);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, String(c.content ?? ""));
        return `escrito ${path.relative(cwd, f)} (${String(c.content ?? "").length} caracteres)`;
      }
      case "edit_file": {
        const f = resolveInside(cwd, c.path);
        const src = fs.readFileSync(f, "utf8");
        const old = String(c.old ?? "");
        const n = old ? src.split(old).length - 1 : 0;
        if (n !== 1) return `error: "old" aparece ${n} veces en ${c.path}; debe aparecer exactamente una`;
        fs.writeFileSync(f, src.replace(old, () => String(c.new ?? "")));
        return `editado ${c.path}`;
      }
      case "run":
        return cap(await exec(process.platform === "win32" ? "cmd" : "bash", process.platform === "win32" ? ["/c", String(c.command)] : ["-lc", String(c.command)], cwd, signal));
      case "gh": {
        if (!Array.isArray(c.args)) return `error: "args" debe ser una lista`;
        return cap(await exec("gh", c.args.map(String), cwd, signal));
      }
      default:
        return `error: herramienta desconocida "${c.name}"`;
    }
  } catch (e: any) {
    return `error: ${e?.message ?? e}`;
  }
}

export function formatResults(results: { call: ToolCall; output: string }[], errors: string[]): string {
  const parts = results.map((r) => `### ${toolTitle(r.call)}\n\`\`\`\n${r.output}\n\`\`\``);
  for (const e of errors) parts.push(`### bloque tool no válido\n${e}\nRepítelo con JSON válido.`);
  return `[dots-acp] Resultados de herramientas:\n\n${parts.join("\n\n")}\n\nSigue con la tarea. Si has terminado, responde sin bloques tool.`;
}
