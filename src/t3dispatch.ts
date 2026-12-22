import { execFile } from "node:child_process";

type RunT3 = (args: string[], signal: AbortSignal, input?: string) => Promise<string>;

function runT3(args: string[], signal: AbortSignal, input?: string): Promise<string> {
  const binary = process.env.DOTS_T3_BIN ?? `${process.env.HOME}/.t3/bin/t3`;
  const base = process.env.DOTS_T3_BASE_DIR;
  const command = base ? [args[0], args[1], "--base-dir", base, ...args.slice(2)] : args;
  return new Promise((resolve, reject) => {
    const child = execFile(binary, command, { signal, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const uuid = "[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}";
const dispatchPattern = new RegExp(`^/enviar[ \\t]+(${uuid})[ \\t]+(${uuid})\\s+([\\s\\S]+)$`);
export const isDispatch = (text: string) => /^\/enviar(?:\s|$)/.test(text);

export async function dispatch(
  text: string,
  signal: AbortSignal,
  allowed = (process.env.DOTS_T3_WRITE_PROJECTS ?? "").split(",").map((id) => id.trim()),
  run: RunT3 = runT3,
): Promise<string> {
  const match = dispatchPattern.exec(text);
  if (!match || !match[3].trim() || Buffer.byteLength(match[3]) > 16_000) {
    return "Uso: /enviar <id-proyecto> <id-hilo> <encargo de hasta 16 000 bytes>";
  }
  const [, project, thread, message] = match;
  if (!allowed.includes(project)) return "Ese proyecto no está habilitado para recibir encargos desde Mi Dot.";

  try {
    const threads: unknown = JSON.parse(await run(["thread", "list", "--project", project, "--json"], signal));
    const target = Array.isArray(threads) && threads.find((item) =>
      item?.threadId === thread && item?.projectId === project &&
      typeof item?.link === "string" && item.parentThreadId === null && item.settled === false
    );
    if (!target) return "El hilo debe pertenecer al proyecto indicado, ser principal y estar abierto.";
    if (signal.aborted) return "Envío cancelado antes de contactar con T3 Code.";
    const destination = target.link;
    try {
      await run(["thread", "send", thread, "-"], signal, message.trim());
      return `T3 Code aceptó el encargo para ${destination}.`;
    } catch {
      return `T3 Code no confirmó el envío a ${destination}. Comprueba el hilo antes de repetirlo.`;
    }
  } catch {
    return "No pude verificar el destino en T3 Code. El encargo no se envió.";
  }
}
