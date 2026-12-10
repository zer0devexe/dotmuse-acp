import { runDoctor } from "./doctor.js";
import { runAgent } from "./agent.js";
import { runLogin } from "./login.js";
import { rotateToken, runServe } from "./mcp/daemon.js";
import { closeContext } from "./browser.js";
import { flushLog, log } from "./log.js";
import { runTunnelUrl } from "./tunnel.js";

const cmd = process.argv[2];
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(
    "Uso: dots-acp [comando]\n\n" +
    "Comandos:\n" +
    "  (sin comando)  Inicia el agente ACP por stdio (para T3 Code u otro cliente ACP)\n" +
    "  login          Abre Chromium para iniciar sesión en Dot (o Muse con DOTS_BACKEND=meta)\n" +
    "  doctor [--json]  Diagnostica la instalación y el estado local\n" +
    "  serve          Arranca el daemon MCP + IPC local para herramientas nativas y MCP Events\n" +
    "  tunnel-url     Muestra la URL del túnel y los pasos del conector (sin token)\n" +
    "  rotate-token https://<tu-host>  Regenera el token MCP e imprime la URL para ChatGPT\n" +
    "  --help, -h     Muestra esta ayuda\n\n" +
    "Variables útiles:\n" +
    "  DOTS_BACKEND=chatgpt|meta      Asistente por defecto (muse-acp fija meta)\n" +
    "  DOTS_TRANSPORT=mcp-events      Usa MCP Events en Dot (prioridad sobre config.json)\n" +
    "  DOTS_HEADLESS=0                Muestra la ventana de Chromium (1 por defecto)\n" +
    "  DOTS_LOG_FORMAT=json           Escribe un objeto JSON por línea en los logs\n" +
    "  DOTS_DEBUG=1                   Activa logs detallados en ~/.config/dots-acp/dots-acp.log\n",
  );
  process.exit(0);
}
if (cmd === "rotate-token") {
  try {
    console.log(rotateToken(process.argv[3]));
  } catch (error) {
    log(error instanceof Error ? error.message : "No se pudo rotar el token MCP.");
    process.exitCode = 1;
  }
} else if (cmd === "doctor") {
  process.exitCode = await runDoctor(process.argv.slice(3));
} else {
  await run();
}

async function run() {
  const shutdown = new AbortController();
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  if (process.platform === "win32") signals.push("SIGBREAK");

  function stop(signal: NodeJS.Signals) {
    if (shutdown.signal.aborted) {
      // Second signal: the user does not want to wait for the graceful drain.
      log(`${signal} de nuevo: salida forzada.`);
      void closeContext().finally(async () => { await flushLog(); process.exit(process.exitCode ?? 1); });
      return;
    }
    process.exitCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 149;
    shutdown.abort();
    if (cmd === "login") void closeContext().finally(async () => { await flushLog(); process.exit(); });
  }

  for (const signal of signals) process.on(signal, stop);
  try {
    await (cmd === "tunnel-url" ? runTunnelUrl() : cmd === "login" ? runLogin() : cmd === "serve" ? runServe(shutdown.signal) : runAgent(shutdown.signal));
    await flushLog();
    if (shutdown.signal.aborted && cmd !== "serve") process.exit();
  } catch (e: any) {
    log("error fatal:", e?.stack ?? e);
    await closeContext();
    await flushLog();
    process.exit(1);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}
