import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { log } from "./log.js";
import { ensurePrivateDir, writePrivateFile } from "./secure.js";
import { acquireFileLock, isPidAlive } from "./sessions.js";

/**
 * One Chromium per profile, shared by every dots-acp process (one per T3 chat).
 *
 * The browser is launched as an independent (detached) process, never as a child tied to the
 * launcher's lifetime, and every process (including the one that launched it) talks to it over
 * CDP. Each process registers itself as a client inside the profile; the last client to leave
 * closes the browser, everyone else only disconnects.
 */

/** File (0600, inside the 0700 profile) where the launcher records the secret CDP WebSocket URL. */
export const CDP_FILE = "dotmuse-cdp.json";
/** Serializes attach/launch/close of the shared browser across processes. */
export const LAUNCH_LOCK_FILE = "dotmuse-launch.lock";
/** One file per live process attached to the shared browser. */
export const CLIENTS_DIR = "dotmuse-clients";
/** Written by Chromium itself inside --user-data-dir: "<port>\n/devtools/browser/<id>". */
const DEVTOOLS_ACTIVE_PORT = "DevToolsActivePort";

export type CdpInfo = { port?: number; ws?: string; pid?: number; detached?: boolean; headless?: boolean; visible?: boolean };

/**
 * WebSocket URL of the browser that owns `profileDir`, read from the file its launcher wrote inside
 * the profile. Only our user can read it, and connecting to that exact URL (random per launch)
 * proves the process on the port is our browser, not another listener squatting the port.
 */
export function ownBrowserWsUrl(profileDir: string, port: number): string {
  let info: CdpInfo;
  try { info = JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")); }
  catch { throw new Error(`El perfil ${profileDir} está en uso pero no encuentro ${CDP_FILE}; cierra el otro navegador.`); }
  const ws = info.ws ?? "";
  if (info.port !== port || !new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[\\w-]+$`).test(ws))
    throw new Error(`El navegador del perfil ${profileDir} no escucha en el puerto ${port}; no me conecto.`);
  return ws;
}

function readCdpInfo(profileDir: string): CdpInfo | null {
  try { return JSON.parse(fs.readFileSync(path.join(profileDir, CDP_FILE), "utf8")); } catch { return null; }
}

/** Chromium flags for the shared browser (Playwright's own defaults that matter, plus ours). */
const HEADFUL_UA = process.platform === "linux"
  ? "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
  : process.platform === "darwin"
    ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
    : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

export function sharedBrowserArgs(o: {
  profileDir: string; port: number; windowClass: string; headless: boolean; visible: boolean; platform?: NodeJS.Platform;
}): string[] {
  const platform = o.platform ?? process.platform;
  return [
    `--user-data-dir=${o.profileDir}`,
    `--remote-debugging-port=${o.port}`,
    "--remote-debugging-address=127.0.0.1",
    "--disable-blink-features=AutomationControlled",
    // Same cookie encryption as Playwright's launch: without these the saved login is unreadable.
    "--password-store=basic",
    "--use-mock-keychain",
    // The window usually lives hidden (special workspace): keep timers and rendering running.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-back-forward-cache",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-dev-shm-usage",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-search-engine-choice-screen",
    "--disable-features=MediaRouter,PaintHolding,LensOverlay",
    "--no-default-browser-check",
    "--no-first-run",
    "--no-service-autorun",
    "--disable-infobars",
    "--disable-sync",
    // Playwright launches Chromium without its sandbox by default; keep that so it starts everywhere.
    "--no-sandbox",
    "--window-size=1280,1000",
    ...(o.headless ? [
      "--headless=new", "--hide-scrollbars", "--mute-audio",
      // Headless announces itself as "HeadlessChrome" and sets navigator.webdriver: Cloudflare blocks both.
      `--user-agent=${process.env.DOTS_USER_AGENT?.trim() || HEADFUL_UA}`,
      "--disable-blink-features=AutomationControlled",
      "--lang=es-ES",
    ] : []),
    // Own window class so window managers can hide it (e.g. Hyprland special workspace).
    ...(!o.visible && platform === "linux" ? [`--class=${o.windowClass}`] : []),
    "about:blank",
  ];
}

export type SpawnedBrowser = { pid?: number; exited: Promise<unknown>; hasExited: () => boolean; kill: () => void };

export type SharedBrowserDeps = {
  executablePath: () => string;
  spawnBrowser: (executable: string, args: string[]) => SpawnedBrowser;
  connect: (ws: string, timeoutMs: number) => Promise<Browser>;
  /** Browser WebSocket URL served at http://127.0.0.1:<port>/json/version, or null if nothing answers. */
  probeCdp: (port: number, timeoutMs: number) => Promise<string | null>;
};

const defaultDeps: SharedBrowserDeps = {
  executablePath: () => chromium.executablePath(),
  spawnBrowser(executable, args) {
    // detached: own process group/session, so it survives the launcher and its signals.
    const child = spawn(executable, args, { detached: true, stdio: "ignore", windowsHide: false });
    let done = false;
    const exited = new Promise<unknown>((resolve) => {
      child.once("exit", (code) => { done = true; resolve(code); });
      child.once("error", (e) => { done = true; resolve(e); });
    });
    child.unref();
    return { pid: child.pid, exited, hasExited: () => done, kill: () => { try { child.kill(); } catch {} } };
  },
  connect: (ws, timeoutMs) => chromium.connectOverCDP(ws, { timeout: timeoutMs }),
  async probeCdp(port, timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
      const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
      return typeof webSocketDebuggerUrl === "string" ? webSocketDebuggerUrl : null;
    } catch {
      return null;
    }
  },
};

export type SharedBrowserOptions = {
  profileDir: string;
  port: number;
  windowClass: string;
  headless?: boolean;
  /** Login: no window class, so the window manager shows it (only matters if we launch it). */
  visible?: boolean;
  connectTimeoutMs?: number;
  launchTimeoutMs?: number;
  lockTimeoutMs?: number;
  releaseLockTimeoutMs?: number;
  closeWaitMs?: number;
  pollMs?: number;
  deps?: Partial<SharedBrowserDeps>;
};

export type SharedBrowserHandle = {
  browser: Browser;
  context: BrowserContext;
  /** True if this call launched the browser (it starts with only a blank tab). */
  launched: boolean;
  /** True if attached to an existing shared browser that was launched headless or hidden. */
  attachedHidden: boolean;
  /** Disconnects; also closes the browser if no other live process is attached to it. */
  release: () => Promise<void>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Best-effort cleanup of our client files if the process exits without releasing.
const liveClientFiles = new Set<string>();
let exitHookInstalled = false;
function trackClientFile(file: string) {
  liveClientFiles.add(file);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => { for (const f of liveClientFiles) try { fs.unlinkSync(f); } catch {} });
}
function removeClientFile(file: string) {
  liveClientFiles.delete(file);
  try { fs.unlinkSync(file); } catch {}
}

/** Other processes still attached to the profile's browser (dead ones are pruned). */
export function liveClients(profileDir: string, exceptFile?: string): string[] {
  const dir = path.join(profileDir, CLIENTS_DIR);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const alive: string[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (file === exceptFile) continue;
    let pid = NaN;
    try { pid = Number(JSON.parse(fs.readFileSync(file, "utf8")).pid); } catch {}
    if (isPidAlive(pid)) alive.push(file);
    else try { fs.unlinkSync(file); } catch {}
  }
  return alive;
}

/**
 * On Linux/macOS Chromium marks the profile with a SingletonLock symlink to "<host>-<pid>".
 * Returns that pid if a live Chromium on this host holds the profile, else null.
 */
export function profileHolderPid(profileDir: string): number | null {
  if (process.platform === "win32") return null;
  let target: string;
  try { target = fs.readlinkSync(path.join(profileDir, "SingletonLock")); } catch { return null; }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m || m[1] !== os.hostname()) return null;
  const pid = Number(m[2]);
  if (!isPidAlive(pid)) return null;
  if (process.platform === "linux") {
    try {
      if (!/chrom/i.test(fs.readFileSync(`/proc/${pid}/comm`, "utf8"))) return null; // pid reused
    } catch {}
  }
  return pid;
}

async function tryConnect(deps: SharedBrowserDeps, profileDir: string, port: number, timeoutMs: number) {
  const info = readCdpInfo(profileDir);
  if (info?.detached && info.pid && !isPidAlive(info.pid)) return null;
  let ws: string;
  try { ws = ownBrowserWsUrl(profileDir, port); } catch { return null; }
  try {
    return { browser: await deps.connect(ws, timeoutMs), ws };
  } catch {
    log(`el navegador registrado en ${profileDir} no responde por CDP; intento recuperarlo`);
    return null;
  }
}

async function launch(deps: SharedBrowserDeps, o: Required<Pick<SharedBrowserOptions,
  "profileDir" | "port" | "windowClass" | "headless" | "visible" | "launchTimeoutMs" | "pollMs">>): Promise<{ ws: string; child: SpawnedBrowser }> {
  const holder = profileHolderPid(o.profileDir);
  if (holder !== null)
    throw new Error(
      `El navegador del perfil ${o.profileDir} (pid ${holder}) sigue abierto pero no responde por CDP en el puerto ${o.port}; ` +
      "ciérralo y vuelve a intentarlo.",
    );
  // If something already answers on the port it is not the browser we are about to launch:
  // refuse rather than trust whatever WebSocket URL it hands out.
  if (await deps.probeCdp(o.port, 1_000))
    throw new Error(`El puerto ${o.port} ya está en uso por otro proceso; no puedo lanzar el navegador de ${o.profileDir} (ciérralo o cambia el puerto con DOTS_CDP_PORT).`);
  const portFile = path.join(o.profileDir, DEVTOOLS_ACTIVE_PORT);
  try { fs.unlinkSync(portFile); } catch {}
  try { fs.unlinkSync(path.join(o.profileDir, CDP_FILE)); } catch {}

  const args = sharedBrowserArgs(o);
  log(`lanzando navegador compartido (perfil ${o.profileDir}, puerto ${o.port})`);
  const child = deps.spawnBrowser(deps.executablePath(), args);
  const wsRe = new RegExp(`^ws://127\\.0\\.0\\.1:${o.port}/devtools/browser/[\\w-]+$`);
  const deadline = Date.now() + o.launchTimeoutMs;
  while (Date.now() < deadline) {
    // Chromium writes DevToolsActivePort in the (private) profile in some versions; otherwise ask the port.
    let ws: string | null = null;
    try {
      const [portLine, wsPath] = fs.readFileSync(portFile, "utf8").split(/\r?\n/);
      if (Number(portLine) === o.port) ws = `ws://127.0.0.1:${o.port}${wsPath}`;
    } catch {}
    if (!ws && !child.hasExited()) ws = await deps.probeCdp(o.port, 1_000);
    if (ws && wsRe.test(ws)) {
      writePrivateFile(
        path.join(o.profileDir, CDP_FILE),
        JSON.stringify({ port: o.port, ws, pid: child.pid, detached: true, headless: o.headless, visible: o.visible }),
      );
      return { ws, child };
    }
    if (child.hasExited())
      throw new Error(`Chromium terminó al arrancar (perfil ${o.profileDir}); ¿hay otro navegador usando ese perfil?`);
    await sleep(o.pollMs);
  }
  child.kill(); // our own just-spawned process, useless without CDP
  throw new Error(`Chromium no abrió el puerto de depuración ${o.port} en ${o.launchTimeoutMs} ms; ¿está ocupado el puerto? Puedes cambiarlo con DOTS_CDP_PORT.`);
}

/**
 * Attaches to the profile's shared browser over CDP, launching it detached if nobody has.
 * Attach and launch run under a cross-process lock so two processes starting at once
 * launch only one browser; a registered browser that does not answer is relaunched.
 */
export async function attachSharedBrowser(opts: SharedBrowserOptions): Promise<SharedBrowserHandle> {
  const deps: SharedBrowserDeps = { ...defaultDeps, ...opts.deps };
  const o = {
    profileDir: opts.profileDir,
    port: opts.port,
    windowClass: opts.windowClass,
    headless: opts.headless ?? false,
    visible: opts.visible ?? false,
    launchTimeoutMs: opts.launchTimeoutMs ?? 30_000,
    pollMs: opts.pollMs ?? 100,
  };
  const connectTimeoutMs = opts.connectTimeoutMs ?? 10_000;
  const lockTimeoutMs = opts.lockTimeoutMs ?? o.launchTimeoutMs + 3 * connectTimeoutMs + 10_000;
  const releaseLockTimeoutMs = opts.releaseLockTimeoutMs ?? 10_000;
  const closeWaitMs = opts.closeWaitMs ?? 3_000;

  // The profile holds the logged-in cookies: owner only.
  ensurePrivateDir(o.profileDir);
  ensurePrivateDir(path.join(o.profileDir, CLIENTS_DIR));
  const lockPath = path.join(o.profileDir, LAUNCH_LOCK_FILE);
  const clientFile = path.join(o.profileDir, CLIENTS_DIR, `${process.pid}-${randomUUID()}.json`);

  const unlock = await acquireFileLock(lockPath, AbortSignal.timeout(lockTimeoutMs), { pollMs: Math.min(o.pollMs, 50) });
  if (!unlock) throw new Error(`Otro proceso lleva demasiado tiempo arrancando el navegador de ${o.profileDir}.`);

  let browser: Browser;
  let ws: string;
  let launched = false;
  let attachedHidden = false;
  try {
    // Register first: a process closing the browser right now (under the same lock) will see us.
    writePrivateFile(clientFile, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    trackClientFile(clientFile);

    const existing = await tryConnect(deps, o.profileDir, o.port, connectTimeoutMs);
    if (existing) {
      ({ browser, ws } = existing);
      const existingInfo = readCdpInfo(o.profileDir);
      attachedHidden = Boolean(existingInfo && (existingInfo.headless === true || existingInfo.visible === false));
      log(`conectado al navegador compartido (puerto ${o.port})`);
    } else {
      const launchedBrowser = await launch(deps, o);
      ws = launchedBrowser.ws;
      launched = true;
      let connected: Browser | null = null;
      for (let i = 0; i < 3 && !connected; i++) {
        try { connected = await deps.connect(ws, connectTimeoutMs); }
        catch { if (i < 2) await sleep(o.pollMs); }
      }
      if (!connected) {
        launchedBrowser.child.kill();
        try { fs.unlinkSync(path.join(o.profileDir, CDP_FILE)); } catch {}
        throw new Error(`Chromium arrancó, pero no pude conectar por CDP al puerto ${o.port}.`);
      }
      browser = connected;
    }
  } catch (e) {
    removeClientFile(clientFile);
    throw e;
  } finally {
    unlock();
  }

  const context = browser.contexts()[0] ?? (await browser.newContext());
  let released = false;
  browser.on("disconnected", () => removeClientFile(clientFile));

  const release = async () => {
    if (released) return;
    released = true;
    const relock = await acquireFileLock(lockPath, AbortSignal.timeout(releaseLockTimeoutMs), { pollMs: 50 }).catch(() => null);
    try {
      removeClientFile(clientFile);
      const info = readCdpInfo(o.profileDir);
      // Only close a browser we launched detached (an older dots-acp's browser belongs to its launcher),
      // only if it is the one we are attached to, and only when nobody else is attached.
      const last = relock !== null && liveClients(o.profileDir).length === 0;
      if (last && info?.detached && info.ws === ws && browser.isConnected()) {
        log("último proceso conectado: cierro el navegador compartido");
        try {
          const cdp = await browser.newBrowserCDPSession();
          await cdp.send("Browser.close");
        } catch {}
        const closeDeadline = Date.now() + closeWaitMs;
        const waitPollMs = Math.min(o.pollMs, 50);
        while (Date.now() < closeDeadline) {
          const listening = await deps.probeCdp(o.port, 300);
          const pidGone = !info.pid || info.pid === process.pid || !isPidAlive(info.pid);
          if (!listening && (!browser.isConnected() || pidGone)) break;
          await sleep(waitPollMs);
        }
        try { fs.unlinkSync(path.join(o.profileDir, CDP_FILE)); } catch {}
      }
      await browser.close().catch(() => {}); // over CDP this only disconnects
    } finally {
      relock?.();
    }
  };

  return { browser, context, launched, attachedHidden, release };
}
