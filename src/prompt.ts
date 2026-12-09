// Turns what the ACP client sends into what the Dot should see.

/** Harness blocks some clients (e.g. T3 Code) wrap around the user's words. */
const HARNESS_TAGS = [
  "runtime_info", "t3_code_instructions", "pull_request_linking", "system-reminder", "system_reminder",
  "t3_context", "environment_context", "context", "instructions",
];

/** Replaces fenced Markdown with opaque placeholders until harness markup has been removed. */
function protectFences(raw: string) {
  let prefix = "\u0000fence";
  while (raw.includes(prefix)) prefix += "-";
  const blocks: string[] = [];
  let fence: string | undefined;
  let block: string[] = [];
  const hide = () => {
    const token = `${prefix}${blocks.length}\u0000`;
    blocks.push(block.join("\n"));
    block = [];
    return token;
  };
  const exposed: string[] = [];
  for (const line of raw.split("\n")) {
    if (fence) {
      block.push(line);
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) {
        exposed.push(hide());
        fence = undefined;
      }
    } else {
      const envelope = /^([ \t]*<user_request>)/.exec(line)?.[1] ?? "";
      const content = line.slice(envelope.length);
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
      if (opening && (opening[1][0] === "~" || !opening[2].includes("`"))) {
        fence = opening[1];
        block.push(content);
        if (envelope) exposed.push(envelope);
      } else {
        exposed.push(line);
      }
    }
  }
  if (fence) exposed.push(hide());
  return {
    text: exposed.join("\n"),
    restore: (text: string) => text.replace(new RegExp(`${prefix}(\\d+)\u0000`, "g"), (_, i) => blocks[Number(i)]),
  };
}

/** Keeps only the user's own text: unwraps <user_request> and drops harness blocks. */
export function cleanPrompt(raw: string): string {
  const protectedFences = protectFences(raw.replace(/\r\n/g, "\n"));
  raw = protectedFences.text;
  // T3 Code context handoff (switching provider mid-thread): keep only the new user message.
  const req = raw.match(/<user_request>([\s\S]*?)<\/user_request>/);
  if (req) raw = req[1];
  // T3 Code context handoff (switching provider mid-thread): keep only the new user message.
  if (/^\s*Context handoff/.test(raw)) {
    const at = raw.lastIndexOf("User message:");
    if (at >= 0) raw = raw.slice(at + "User message:".length);
  }
  if (req) return protectedFences.restore(raw.trim());
  let out = raw;
  for (const tag of HARNESS_TAGS) {
    out = out.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "g"), "");
  }
  return protectedFences.restore(out.replace(/\n{3,}/g, "\n\n").trim());
}

/** Slash commands advertised to the client. Advertising "goal" enables T3 Code's /goal. */
export const AVAILABLE_COMMANDS = [
  {
    name: "goal",
    description: "Da al asistente un objetivo para que trabaje en él hasta terminarlo",
    input: { hint: "objetivo (o: clear)" },
  },
];

/** Rewrites slash commands into plain instructions for the Dot. Returns null if not a command. */
export function expandCommand(text: string): string | null {
  const m = text.match(/^\/goal(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const arg = (m[1] ?? "").trim();
  if (!arg) return "¿Cuál es el objetivo activo que tienes ahora y cómo va?";
  if (/^(clear|stop|cancel|borrar|parar)$/i.test(arg))
    return "Olvida el objetivo que te di antes; ya no hace falta que sigas con él.";
  return `Nuevo objetivo: ${arg}\n\nTrabaja en él de forma autónoma hasta completarlo. Cuando termines, resume lo que hiciste.`;
}

export function toDotText(raw: string): string {
  const clean = cleanPrompt(raw);
  return expandCommand(clean) ?? clean;
}
