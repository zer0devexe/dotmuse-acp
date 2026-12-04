// Turns what the ACP client sends into what the Dot should see.

/** Harness blocks some clients (e.g. T3 Code) wrap around the user's words. */
const HARNESS_TAGS = [
  "runtime_info", "t3_code_instructions", "pull_request_linking", "system-reminder", "system_reminder",
  "t3_context", "environment_context", "context", "instructions",
];

/** Keeps only the user's own text: unwraps <user_request> and drops harness blocks. */
export function cleanPrompt(raw: string): string {
  raw = raw.replace(/\r\n/g, "\n");
  // T3 Code context handoff (switching provider mid-thread): keep only the new user message.
  const req = raw.match(/<user_request>([\s\S]*?)<\/user_request>/);
  if (req) raw = req[1];
  // T3 Code context handoff (switching provider mid-thread): keep only the new user message.
  if (/^\s*Context handoff/.test(raw)) {
    const at = raw.lastIndexOf("User message:");
    if (at >= 0) raw = raw.slice(at + "User message:".length);
  }
  if (req) return raw.trim();
  let out = raw;
  for (const tag of HARNESS_TAGS) {
    out = out.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "g"), "");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Slash commands advertised to the client. Advertising "goal" enables T3 Code's /goal. */
export const AVAILABLE_COMMANDS = [
  {
    name: "goal",
    description: "Da al Dot un objetivo para que trabaje en él hasta terminarlo",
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
