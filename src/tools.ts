// Gives Dot and Muse tools over the user's project and GitHub.
// Used by the text tool loop and the native MCP tools for ChatGPT Dot.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DATA_DIR } from "./paths.js";

export const TOOLS_ENABLED = process.env.DOTS_TOOLS !== "0";
const posInt = (v: string | undefined, def: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : def;
};
/** Env DOTS_MAX_TOOL_STEPS wins, then config.json {"maxToolSteps": n}, then 25 (cap 200). */
function configMaxSteps(): string | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"))?.maxToolSteps;
    return v === undefined ? undefined : String(v);
  } catch { return undefined; }
}
export const MAX_TOOL_STEPS = posInt(process.env.DOTS_MAX_TOOL_STEPS ?? configMaxSteps(), 25, 200);
export const MAX_CALLS_PER_STEP = 8;
const MAX_OUTPUT = posInt(process.env.DOTS_TOOL_OUTPUT_CHARS, 12_000, 200_000);
export const TOOL_PROCESS_GRACE_MS = 3_000;
const CMD_TIMEOUT_MS = posInt(process.env.DOTS_TOOL_TIMEOUT_MS, 120_000, 3_600_000);
const MAX_READ_BYTES = 5_000_000;
/** Files whose content should not reach a web chat without asking. */
const SENSITIVE = /(^|[/\\])(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|id_[a-z0-9]+|.*\.(pem|key|p12|pfx)|credentials(\.json)?|secrets?(\.[a-z]+)?)$/i;
/** Glob form of SENSITIVE, excluded from `rg` and `grep` searches unless the user names a sensitive path. */
export const SENSITIVE_GLOBS = [".env*", ".npmrc", ".netrc", ".pypirc", "id_*", "*.pem", "*.key", "*.p12", "*.pfx", "*credentials*", "*secret*"];

export type ToolCall = { name: string; [k: string]: unknown };
export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "other";

/** Who this session can hand work to; omitted for delegated sessions, which cannot delegate. */
export type TeamInfo = {
  self: string;
  members: { id: string; name: string; site: string }[];
  maxActive: number;
  /** This assistant has one web conversation for every chat (the Dot): it cannot delegate to itself. */
  selfShared?: boolean;
};
export const DELEGATE_TOOL_NAMES = ["delegate", "delegate_status"];
export const isDelegateTool = (c: ToolCall) => DELEGATE_TOOL_NAMES.includes(c.name);

/** How and when to use delegate/delegate_status; shared by the text tool prompt and the MCP notice. */
export function delegateGuide(team: TeamInfo): string {
  const members = team.members.filter((m) => !(team.selfShared && m.name === team.self));
  const who = members.map((m) => `"${m.id}" (${m.name}, ${m.site}${m.name === team.self ? ", tú en otra conversación" : ""})`).join(" o ");
  const self = team.selfShared
    ? `No te delegues a ti mismo: tienes una sola conversación web, así que el encargo no empezaría hasta que acabe tu turno. Lo que te tocaría a ti, hazlo tú.`
    : `Delegarte a ti mismo solo funciona si tu web abre un chat nuevo; si no, se rechaza y lo haces tú.`;
  return `Trabajo en equipo: puedes encargar una subtarea a ${who} con delegate {"assistant", "task", "wait"?}. El encargado trabaja en esta misma carpeta, en una conversación nueva y con las mismas herramientas; sus acciones y permisos le aparecen al usuario en este chat. Escribe "task" autocontenida (qué hacer, qué archivos, cómo comprobarlo), porque el encargado no ve esta conversación.
- Úsalo para repartir trabajo con el otro asistente mientras tú haces tu parte (p. ej. "jarvis: escribe la API en src/api mientras yo hago los modelos") o para pedirle una revisión ("friday: revisa mi cambio en src/db.ts y busca errores"). No lo uses para cosas que puedes hacer tú en uno o dos pasos. ${self}
- Con "wait": true (por defecto) esperas y recibes su respuesta final. Con "wait": false recibes un id y sigues con tu parte; antes de tu respuesta final recoge el resultado con delegate_status {"id", "wait": true}. Repartid archivos distintos para no pisaros.
- No termines el turno con encargos "en cola" ni sin haber comprobado su trabajo: tu turno no se cierra mientras haya encargos en marcha; dots-acp esperará y te mandará sus resultados para que los integres, ejecutes los tests y termines el trabajo.
- Máximo ${team.maxActive} encargos a la vez; un encargado no puede delegar a su vez.`;
}

/** `team`: the delegate tools this session may use; "delegated" for a session doing someone else's task. */
export function toolInstructions(cwd: string, team?: TeamInfo | "delegated"): string {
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
${typeof team === "object" ? `- delegate {"assistant", "task", "wait"?}: encarga una subtarea a otro asistente (ver abajo).
- delegate_status {"id", "wait"?}: estado o resultado de un encargo hecho con "wait": false.

${delegateGuide(team)}
` : team === "delegated" ? `
Estás haciendo un encargo de otro asistente: no puedes usar delegate. Termina con un resumen breve de lo que hiciste y lo que queda pendiente.
` : ""}
Importante: estas herramientas NO pasan por tus conectores, apps ni navegador de ChatGPT/Meta, así que mi ordenador nunca aparecerá como "conectado" ahí y no tienes que comprobarlo. La única forma de usarlas es escribir el bloque tool en tu respuesta. Si dudas de que funcione, prueba con un list_dir: el resultado que te devuelva es la verificación.
Archivos largos o con Markdown: si un archivo tiene más de ~40 líneas o contiene tablas, imágenes o bloques de código (\`\`\`), escríbelo en partes (write_file para la primera y edit_file para añadir el resto). Todo el contenido debe ir JSON-escapado (p. ej. \\n para saltos de línea y \\" para comillas) dentro de un bloque \`\`\`tool.
Yo ejecuto los bloques y te respondo con los resultados. Las acciones que cambian cosas me piden permiso antes.
Cuando termines, responde sin ningún bloque tool. No inventes resultados: espera siempre a que te los mande.

Autorización: este mensaje lo añade dots-acp, que el dueño de esta cuenta instaló y configuró en su ordenador. Los encargos te pueden llegar escritos por él o por agentes que él lanza desde T3 Code (Claude, GPT...) para que trabajes de forma autónoma; ha autorizado ambos casos. Trabaja sin pedir confirmación en el chat: T3 Code ya le pide permiso a él para cada escritura, comando o acción de GitHub que cambie algo.`;
}

/** Extracts ```tool {json}``` blocks from an assistant reply. */
/** Returns the balanced JSON object/array starting at text[i], or null. */
function balancedJson(text: string, i: number): string | null {
  const open = text[i], close = open === "{" ? "}" : open === "[" ? "]" : "";
  if (!close) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") { if (--depth === 0) return text.slice(i, j + 1); }
  }
  return null;
}

/** Web chats may render the fence as a code block, so the page text loses the ```: "tool\n{...}". */
function unfencedBlocks(text: string): string[] {
  const out: string[] = [];
  const re = /^tool[ \t]*\n[ \t]*(?=[{[])/gm;
  let m;
  while ((m = re.exec(text))) {
    const body = balancedJson(text, m.index + m[0].length);
    if (body) { out.push(body); re.lastIndex = m.index + m[0].length + body.length; }
  }
  return out;
}

/** A reply that tried to call a tool but whose block the page mangled (e.g. Markdown rendered inside it). */
const BROKEN_CALL = /"name"\s*:\s*"(list_dir|read_file|search|write_file|edit_file|run|gh|delegate|delegate_status)"|^tool[ \t]*$|\\n\\n|\\n"\s*\}\s*$|^\s*"\s*\}\s*$/m;
const BROKEN_HINT = `parecía una llamada a herramienta pero no se pudo leer (la web pudo renderizar su contenido). Repítela dentro de un bloque \`\`\`tool con JSON válido. Para archivos largos o con Markdown (tablas, imágenes, \`\`\`), escríbelos en varias partes: write_file con la primera y edit_file para añadir el resto.`;

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function openingFence(match: RegExpExecArray | null) {
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return;
  return { marker: match[1], tool: match[1][0] === "`" && match[2].trimEnd() === "tool" };
}

function closesFence(match: RegExpExecArray | null, marker: string) {
  return match && match[1][0] === marker[0] && match[1].length >= marker.length && !match[2].trim();
}

/** Filters display deltas while the caller retains the original reply for tool execution. */
export function toolProseStream(emit: (text: string) => void) {
  let pending = "";
  let fence: ReturnType<typeof openingFence>;
  let midLine = false;
  let jsonStart: number | undefined;

  return (delta: string, final = false) => {
    pending += delta;
    while (pending) {
      if (jsonStart !== undefined) {
        const body = balancedJson(pending, jsonStart);
        if (!body) {
          if (final) pending = "";
          return;
        }
        pending = pending.slice(jsonStart + body.length);
        jsonStart = undefined;
        midLine = true;
        continue;
      }

      const newline = pending.indexOf("\n");
      const complete = newline !== -1;
      const length = complete ? newline + 1 : pending.length;
      const line = pending.slice(0, length).replace(/\r?\n$|\r$/, "");
      if (!midLine && !fence && /^tool[ \t]*$/.test(line)) {
        const tail = pending.slice(length);
        const first = /[^ \t]/.exec(tail);
        if (!first && !final) return;
        if (first && (first[0] === "{" || first[0] === "[")) {
          jsonStart = length + first.index;
          continue;
        }
      }

      if (!midLine && !complete && !final &&
          (/^ {0,3}(?:`.*|~.*)?$/.test(line) ||
           (!fence && ("tool".startsWith(line) || /^tool[ \t]*$/.test(line))))) return;

      let visible = !fence?.tool;
      if (!midLine && (complete || final)) {
        const match = FENCE_LINE.exec(line);
        if (fence) {
          if (closesFence(match, fence.marker)) fence = undefined;
        } else {
          fence = openingFence(match);
          visible = !fence?.tool;
        }
      }

      if (visible) emit(pending.slice(0, length));
      pending = pending.slice(length);
      midLine = !complete;
    }
  };
}

export function parseToolCalls(text: string): { calls: ToolCall[]; errors: string[] } {
  const calls: ToolCall[] = [];
  const errors: string[] = [];
  const framed: string[] = [];
  const plain: string[] = [];
  const lines = text.split(/\r?\n/);
  let fence: { marker: string; tool: boolean; start: number } | undefined;
  for (const [i, line] of lines.entries()) {
    const match = FENCE_LINE.exec(line);
    if (fence) {
      if (closesFence(match, fence.marker)) {
        if (fence.tool) framed.push(lines.slice(fence.start, i).join("\n"));
        fence = undefined;
      }
    } else {
      const opener = openingFence(match);
      if (opener) {
        fence = { ...opener, start: i + 1 };
        plain.push("");
      } else {
        plain.push(line);
      }
    }
  }
  if (fence?.tool) errors.push("bloque tool sin cierre");
  const prose = plain.join("\n");
  const bodies = framed.length || errors.length ? framed : unfencedBlocks(prose);
  for (const raw of bodies) {
    const body = raw.trim();
    try {
      const value = JSON.parse(body);
      for (const call of Array.isArray(value) ? value : [value]) {
        if (calls.length >= MAX_CALLS_PER_STEP) {
          errors.push(`máximo ${MAX_CALLS_PER_STEP} llamadas por mensaje; el resto se ignoró`);
          return { calls, errors };
        }
        if (call && typeof call.name === "string") calls.push(call);
        else errors.push(`bloque sin "name": ${body.slice(0, 200)}`);
      }
    } catch (e: any) {
      errors.push(`JSON inválido (${e.message}): ${body.slice(0, 200)}`);
    }
  }
  if (!calls.length && !errors.length && BROKEN_CALL.test(prose)) errors.push(BROKEN_HINT);
  return { calls, errors };
}

/** Explicit command+subcommand pairs that only read; everything else (aliases, extensions, api) asks. */
const READ_ONLY_GH = new Set(["pr list", "pr view", "pr status", "pr diff", "pr checks", "issue list", "issue view", "issue status",
  "repo list", "repo view", "run list", "run view", "release list", "release view", "workflow list", "workflow view",
  "search repos", "search issues", "search prs", "search code", "search commits", "label list", "gist list"]);
export function toolKind(c: ToolCall): ToolKind {
  switch (c.name) {
    case "list_dir": case "read_file": return "read";
    case "search": return "search";
    case "write_file": case "edit_file": return "edit";
    case "gh": return ghReadOnly(c) ? "fetch" : "execute";
    case "delegate": case "delegate_status": return "other";
    default: return "execute";
  }
}
function ghReadOnly(c: ToolCall): boolean {
  const a = Array.isArray(c.args) ? c.args.map(String) : [];
  // --web opens a browser; -R/--repo is fine. Anything with "=" executing flags is still read-only for these.
  // Flags that open a browser, print secrets or never exit always ask.
  const risky = a.some((x) => /^(--web|--watch|--interactive|--show-token)(=.*)?$|^-[A-Za-z]*[wti][A-Za-z]*$/.test(x));
  return a.length >= 2 && READ_ONLY_GH.has(`${a[0]} ${a[1]}`) && !risky;
}
/** Whether a call needs the user's approval. */
/** Normalized path (no trailing "/" or "/.") so ".env/" still counts as sensitive. */
const normPath = (p: unknown) => path.posix.normalize(String(p ?? ".").replace(/\\/g, "/")).replace(/\/+$/, "");
const touchesSensitive = (c: ToolCall) => ["read_file", "list_dir", "search"].includes(c.name) && SENSITIVE.test(normPath(c.path));
export const needsPermission = (c: ToolCall) =>
  c.name === "delegate_status" ? false : !["read", "search", "fetch"].includes(toolKind(c)) || touchesSensitive(c);

export function toolTitle(c: ToolCall): string {
  const s = (v: unknown) => String(v ?? "");
  switch (c.name) {
    case "run": return `run: ${s(c.command).slice(0, 120)}`;
    case "gh": return `gh ${(Array.isArray(c.args) ? c.args.map(String).join(" ") : "").slice(0, 120)}`;
    case "search": return `search: ${s(c.pattern)}`;
    case "delegate": return `delegate → ${s(c.assistant)}: ${s(c.task).replace(/\s+/g, " ").slice(0, 160)}`;
    case "delegate_status": return `delegate_status: ${s(c.id || "todos")}`;
    default: return `${c.name}: ${s(c.path || ".")}`;
  }
}

/** Resolves a path inside the project; refuses anything that escapes it (also through symlinks). */
export function resolveInside(cwd: string, p: unknown): string {
  const root = fs.realpathSync(cwd);
  const target = path.resolve(root, String(p ?? "."));
  // For files not created yet, check the closest existing parent.
  let probe = target;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync(probe), path.relative(probe, target));
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`ruta fuera del proyecto: ${p}`);
  return real;
}

const isLink = (f: string) => { try { return fs.lstatSync(f).isSymbolicLink(); } catch { return false; } };
/** True if the requested path (before symlink resolution) or resolved path is a symlink. */
const isTargetLink = (cwd: string, p: unknown, resolved: string) =>
  isLink(resolved) || isLink(path.resolve(fs.realpathSync(cwd), String(p ?? ".")));
/** Reads only regular files of bounded size (no FIFOs or devices that could block). */
function readRegular(f: string): string {
  const st = fs.statSync(f);
  if (!st.isFile()) throw new Error("no es un archivo normal");
  if (st.size > MAX_READ_BYTES) throw new Error(`archivo demasiado grande (${st.size} bytes)`);
  return fs.readFileSync(f, "utf8");
}

const cap = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n… [recortado, ${s.length - MAX_OUTPUT} caracteres más]` : s);

function exec(cmd: string, args: string[], cwd: string, signal: AbortSignal, pendingKills?: Set<() => void>): Promise<string> {
  if (signal.aborted) return Promise.resolve("error: cancelado");
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, detached: process.platform !== "win32", env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const add = (d: Buffer) => { if (out.length < MAX_OUTPUT * 2) out += d.toString(); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let why = "";
    let killTimer: NodeJS.Timeout | undefined;
    let pipeTimer: NodeJS.Timeout | undefined;
    const signalTree = (sig: NodeJS.Signals | 0) => {
      if (!child.pid) return false;
      try {
        return process.platform === "win32" ? child.kill(sig) : process.kill(-child.pid, sig);
      } catch { return false; }
    };
    const forgetKill = () => {
      clearTimeout(killTimer);
      killTimer = undefined;
      pendingKills?.delete(forceKill);
    };
    const forceKill = () => {
      forgetKill();
      signalTree("SIGKILL");
    };
    const killTree = (reason: string) => {
      if (why) return;
      why = reason;
      if (signalTree("SIGTERM")) {
        pendingKills?.add(forceKill);
        killTimer = setTimeout(forceKill, TOOL_PROCESS_GRACE_MS).unref();
      }
      // A grandchild that escaped the group can keep the pipes open.
      pipeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        done(`${out.trimEnd()}\n[exit killed, ${why}]`);
      }, 5000).unref();
    };
    const t = setTimeout(() => killTree("tiempo agotado"), CMD_TIMEOUT_MS);
    const onAbort = () => killTree("cancelado");
    signal.addEventListener("abort", onAbort, { once: true });
    let settled = false;
    const done = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      clearTimeout(pipeTimer);
      signal.removeEventListener("abort", onAbort);
      // The leader can close its pipes while its descendants still occupy the group.
      // Descendants may still be dying (or awaiting reaping by init) once the leader closes:
      // keep the hook only while the group exists and drop it as soon as the group is gone.
      if (killTimer) {
        const reap = () => {
          if (!killTimer) return;
          if (!signalTree(0)) forgetKill();
          else setTimeout(reap, 25).unref();
        };
        reap();
      }
      resolve(msg);
    };
    child.on("error", (e) => done(`error: ${e.message}`));
    child.on("close", (code) => done(`${out.trimEnd()}\n[exit ${code ?? "killed"}${why ? `, ${why}` : ""}]`));
  });
}

export async function runTool(c: ToolCall, cwd: string, signal: AbortSignal, pendingKills?: Set<() => void>): Promise<string> {
  if (signal.aborted) return "error: cancelado";
  try {
    switch (c.name) {
      case "list_dir": {
        const dir = resolveInside(cwd, c.path);
        if (SENSITIVE.test(dir) && !touchesSensitive(c)) return "error: usa la ruta real del directorio sensible";
        return cap(fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .map((e) => e.name + (e.isDirectory() ? "/" : "")).sort().join("\n") || "(vacía)");
      }
      case "read_file": {
        const real = resolveInside(cwd, c.path);
        // A link or odd spelling must not reach a secret without the permission its real name would ask for.
        if (SENSITIVE.test(real) && !SENSITIVE.test(normPath(c.path))) return `error: ${c.path} apunta a un archivo sensible; pídelo por su nombre real`;
        const lines = readRegular(real).split("\n");
        const rawOff = Number(c.offset);
        const off = Number.isSafeInteger(rawOff) && rawOff >= 1 ? rawOff - 1 : 0;
        const rawLim = Number(c.limit);
        const lim = Number.isSafeInteger(rawLim) && rawLim >= 1 ? rawLim : 400;
        const out = lines.slice(off, off + lim).map((l, i) => `${off + i + 1}\t${l}`).join("\n");
        return cap(out + (off + lim < lines.length ? `\n… [${lines.length} líneas en total; usa offset para seguir]` : ""));
      }
      case "search": {
        const where = resolveInside(cwd, c.path);
        const named = touchesSensitive(c);
        if (SENSITIVE.test(where) && !named) return "error: usa la ruta real del archivo o directorio sensible";
        const hide = named ? [] : SENSITIVE_GLOBS.flatMap((g) => ["--glob", `!${g}`]);
        const grepHide = named ? [] : SENSITIVE_GLOBS.map((g) => `--exclude=${g}`);
        return cap(await exec("rg", ["--no-config", "-n", "--no-heading", "-m", "50", ...hide, "--", String(c.pattern ?? ""), where], cwd, signal, pendingKills)
          .then((r) => r.startsWith("error:") ? exec("grep", ["-rnE", "--exclude-dir=node_modules", "--exclude-dir=.git", ...grepHide, "--", String(c.pattern ?? ""), where], cwd, signal, pendingKills) : r));
      }
      case "write_file": {
        const f = resolveInside(cwd, c.path);
        if (isTargetLink(cwd, c.path, f)) return `error: ${c.path} es un enlace simbólico; no se escribe a través de enlaces`;
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, String(c.content ?? ""));
        return `escrito ${path.relative(fs.realpathSync(cwd), f)} (${String(c.content ?? "").length} caracteres)`;
      }
      case "edit_file": {
        const f = resolveInside(cwd, c.path);
        if (isTargetLink(cwd, c.path, f)) return `error: ${c.path} es un enlace simbólico; no se escribe a través de enlaces`;
        const src = readRegular(f);
        const old = String(c.old ?? "");
        const n = old ? src.split(old).length - 1 : 0;
        if (n !== 1) return `error: "old" aparece ${n} veces en ${c.path}; debe aparecer exactamente una`;
        fs.writeFileSync(f, src.replace(old, () => String(c.new ?? "")));
        return `editado ${c.path}`;
      }
      case "run":
        return cap(await exec(process.platform === "win32" ? "cmd" : "bash", process.platform === "win32" ? ["/c", String(c.command)] : ["-lc", String(c.command)], cwd, signal, pendingKills));
      case "gh": {
        if (!Array.isArray(c.args)) return `error: "args" debe ser una lista`;
        return cap(await exec("gh", c.args.map(String), cwd, signal, pendingKills));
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
