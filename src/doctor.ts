import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { MAX_LOG_BYTES } from "./log.js";
import { IPC_PORT, MIN_MCP_TOKEN_LENGTH } from "./mcp/daemon.js";
import { browserCdpPort, browserProfileDir, CONFIG_DIR, DATA_DIR, LOG_FILE } from "./paths.js";
import { BACKEND } from "./selectors.js";
import { ownBrowserWsUrl } from "./shared-browser.js";

const defaults = {
  nodeVersion: process.versions.node,
  platform: process.platform,
  configDir: CONFIG_DIR,
  dataDir: DATA_DIR,
  logFile: LOG_FILE,
  backend: BACKEND,
  profileOverride: process.env.DOTS_PROFILE_DIR,
  cdpPortOverride: process.env.DOTS_CDP_PORT,
  ipcPort: IPC_PORT,
  ipcToken: process.env.DOTS_IPC_TOKEN,
  stat: statSync,
  lstat: lstatSync,
  read: (file: string) => readFileSync(file, "utf8"),
  executable: () => accessSync(chromium.executablePath(), constants.X_OK),
  browserWs: ownBrowserWsUrl,
  fetch: globalThis.fetch,
  now: Date.now,
};

type Check = { id: string; status: "OK" | "FALLO"; detail: string; advice?: string };

function check(id: string, ok: boolean, detail: string, advice?: string): Check {
  return { id, status: ok ? "OK" : "FALLO", detail, ...(ok ? {} : { advice }) };
}

async function probe(fetchLocal: typeof fetch, port: number, route: string, token?: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await fetchLocal(`http://127.0.0.1:${port}${route}`, {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch {}
  return null;
}

export async function diagnose(overrides: Partial<typeof defaults> = {}): Promise<Check[]> {
  const d = { ...defaults, ...overrides };
  const [major, minor] = d.nodeVersion.split(".").map(Number);
  // Keep in sync with engines.node in package.json.
  const nodeOk = (major === 20 && minor >= 19)
    || (major === 22 && minor >= 13)
    || major >= 24;
  const results = [check("node", nodeOk, `Node.js ${d.nodeVersion}`, "Instala Node.js 20.19+, 22.13+ o 24+ dentro de las versiones admitidas.")];

  try {
    d.executable();
    results.push(check("chromium", true, "Ejecutable de Chromium accesible."));
  } catch {
    results.push(check("chromium", false, "Ejecutable de Chromium inaccesible.", "Instala Chromium con pnpm exec playwright install chromium."));
  }

  const browsers = await Promise.all((["chatgpt", "meta"] as const).map(async (backend) => {
    const selected = backend === d.backend;
    const name = backend === "meta" ? "Muse" : "Dot";
    const dir = browserProfileDir(d.dataDir, backend, selected ? d.profileOverride : undefined);
    const port = browserCdpPort(backend, selected ? d.cdpPortOverride : undefined);
    const login = backend === "meta" ? "muse-acp login" : "dots-acp login con DOTS_BACKEND=chatgpt";
    const profile = ["Cookies", join("Network", "Cookies")].some((file) => {
      try { return d.stat(join(dir, "Default", file)).isFile(); } catch { return false; }
    });
    let ws: string | undefined;
    try { ws = d.browserWs(dir, port); } catch {}
    const version = ws && await probe(d.fetch, port, "/json/version");
    const cdpOk = Boolean(ws && version?.webSocketDebuggerUrl === ws);
    return [
      check(`profile-${backend}`, profile, profile
        ? `${name}: almacén local de cookies presente.`
        : `${name}: falta el almacén local de cookies del perfil.`, `Ejecuta ${login}.`),
      check(`cdp-${backend}`, cdpOk,
        `${name}: CDP ${cdpOk ? "accesible" : "inaccesible"} en el puerto ${port}.`,
        `Abre el navegador con ${login} y comprueba DOTS_CDP_PORT si ya estaba abierto.`),
    ];
  }));
  results.push(...browsers.flat());

  let ipcToken = d.ipcToken;
  if (!ipcToken) {
    try { ipcToken = d.read(join(d.configDir, "ipc-token")).trim(); } catch {}
  }
  const health = ipcToken ? await probe(d.fetch, d.ipcPort, "/health", ipcToken) : null;
  results.push(check("ipc", health?.ok === true, health?.ok === true
    ? "El daemon MCP responde por IPC." : "El daemon MCP no respondió al diagnóstico IPC.",
  "Arranca dots-acp serve con la misma versión y comprueba DOTS_IPC_PORT y las credenciales IPC."));

  const tokenFile = join(d.configDir, "mcp-token");
  try {
    const stat = d.lstat(tokenFile);
    const regular = stat.isFile();
    const privateMode = (stat.mode & 0o7777) === 0o600;
    const valid = regular && d.read(tokenFile).trim().length >= MIN_MCP_TOKEN_LENGTH;
    const ok = valid && (d.platform === "win32" || privateMode);
    const mode = d.platform === "win32" ? "modo POSIX no aplicable en Windows" : `modo ${(stat.mode & 0o7777).toString(8).padStart(4, "0")}`;
    results.push(check("mcp-token", ok, `Archivo mcp-token ${valid ? "válido" : "inválido"} (${mode}).`,
      valid ? "Aplica chmod 600 al archivo mcp-token." : "Revisa mcp-token en la carpeta de configuración del daemon."));
  } catch {
    results.push(check("mcp-token", false, "Archivo mcp-token ausente o ilegible.", "Comprueba DOTS_CONFIG_DIR y ejecuta dots-acp serve para generar el token si falta."));
  }

  try {
    const subscriptions: unknown = JSON.parse(d.read(join(d.configDir, "subscriptions.json")));
    if (!Array.isArray(subscriptions)) throw new Error();
    const now = d.now();
    const expired = subscriptions.filter((sub) => {
      const expiration = sub?.expiresAt;
      if (expiration === null) return false;
      if (!Number.isFinite(expiration)) throw new Error();
      return expiration <= now;
    }).length;
    results.push(check("subscriptions", expired === 0, `Suscripciones caducadas en disco: ${expired}.`,
      "Reconecta el conector MCP en ChatGPT y vuelve a suscribirte a t3.prompt."));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    results.push(check("subscriptions", missing, missing ? "Todavía no hay suscripciones guardadas." : "No se pudo leer subscriptions.json.",
      "Comprueba la configuración y el estado de las suscripciones del daemon."));
  }

  try {
    if (d.logFile === "0") results.push(check("log", true, "Log en disco desactivado."));
    else {
      const stat = d.stat(d.logFile, { throwIfNoEntry: false });
      results.push(check("log", !stat || (stat.isFile() && stat.size <= MAX_LOG_BYTES),
        stat ? `Log: ${stat.size} bytes (límite: ${MAX_LOG_BYTES}).` : "El log aún no existe.",
        "Comprueba DOTS_LOG_FILE y la rotación del log."));
    }
  } catch {
    results.push(check("log", false, "No se pudo consultar el tamaño del log.", "Comprueba DOTS_LOG_FILE y los permisos del log."));
  }
  return results;
}

export async function runDoctor(args: string[]): Promise<number> {
  const json = args.length === 1 && args[0] === "--json";
  if (args.length && !json) {
    console.error("Uso: dots-acp doctor [--json]");
    return 2;
  }
  const checks = await diagnose();
  const ok = checks.every((result) => result.status === "OK");
  if (json) console.log(JSON.stringify({ ok, checks }, null, 2));
  else for (const { status, detail, advice } of checks) {
    console.log(`${status} ${detail}${advice ? ` ${advice}` : ""}`);
  }
  return ok ? 0 : 1;
}
