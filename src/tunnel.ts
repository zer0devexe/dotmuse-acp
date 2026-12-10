import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Helpers for the cloudflared tunnel (named or quick) that exposes `dots-acp serve` to ChatGPT. Never prints the MCP token. */
const METRICS = (process.env.DOTS_TUNNEL_METRICS ?? "127.0.0.1:20241,127.0.0.1:20242,127.0.0.1:20243,127.0.0.1:20244,127.0.0.1:20245").split(",");

/** Returns the current quick-tunnel public URL (https://xxx.trycloudflare.com) or null. */
export async function getQuickTunnelUrl(timeoutMs = 1500): Promise<string | null> {
  for (const m of METRICS) {
    try {
      const r = await fetch(`http://${m.trim()}/quicktunnel`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) continue;
      const j: any = await r.json();
      if (typeof j?.hostname === "string" && j.hostname) return `https://${j.hostname}`;
    } catch { /* try next */ }
  }
  return null;
}

/** Fixed hostname of a named tunnel: DOTS_TUNNEL_URL, or a ~/.cloudflared/*.yml ingress rule pointing at the MCP port. */
export function getNamedTunnelUrl(port = process.env.DOTS_MCP_PORT ?? "8787"): string | null {
  const env = process.env.DOTS_TUNNEL_URL?.trim();
  if (env) return env.replace(/\/+$/, "");
  const dir = join(homedir(), ".cloudflared");
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => /\.ya?ml$/.test(f)); } catch { return null; }
  for (const f of files) {
    let host: string | null = null;
    try {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        const h = line.match(/^\s*-?\s*hostname:\s*["']?([^"'\s]+)/);
        if (h) { host = h[1]; continue; }
        const sv = line.match(/^\s*-?\s*service:\s*["']?(\S+?)["']?\s*$/);
        if (sv && host && new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}/?$`).test(sv[1])) return `https://${host}`;
        if (sv) host = null;
      }
    } catch { /* skip unreadable */ }
  }
  return null;
}

/** Named tunnel first (stable), then quick tunnel. */
export async function getTunnelUrl(): Promise<{ url: string | null; fixed: boolean }> {
  const named = getNamedTunnelUrl();
  if (named) return { url: named, fixed: true };
  return { url: await getQuickTunnelUrl(), fixed: false };
}

export function connectorSteps(url: string | null, fixed = false): string {
  if (url && fixed) return [
    `URL fija del túnel: ${url}`,
    "Conector DotA.Y en ChatGPT (solo hace falta configurarlo una vez):",
    `  1. ChatGPT > Ajustes > Conectores > DotA.Y (MCP): URL ${url}/mcp/<token>  (token en ~/.config/dots-acp/mcp-token; no lo compartas).`,
    "  2. Abre un chat con DotA.Y para que se suscriba a t3.prompt.",
  ].join("\n");
  const base = url ?? "https://<URL-del-túnel>";
  return [
    url ? `URL actual del túnel: ${url}` : "No encuentro el túnel cloudflared (¿está activo dotmuse-cloudflared.service?).",
    "El túnel rápido de cloudflared cambia de URL en cada reinicio; hay que actualizar el conector:",
    "  1. ChatGPT > Ajustes > Conectores > DotA.Y (MCP) > editar la URL del servidor.",
    `  2. Pon ${base}/mcp/<token>  (el token está en ~/.config/dots-acp/mcp-token; no lo compartas).`,
    "  3. Guarda, abre un chat con DotA.Y y deja que vuelva a suscribirse a t3.prompt.",
    "Para una URL fija: `cloudflared tunnel login` + túnel con nombre (ver README).",
  ].join("\n");
}

export async function runTunnelUrl(): Promise<void> {
  const { url, fixed } = await getTunnelUrl();
  process.stdout.write(connectorSteps(url, fixed) + "\n");
  if (!url) process.exitCode = 1;
}
