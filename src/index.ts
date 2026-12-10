import { runAgent } from "./agent.js";
import { runLogin } from "./login.js";
import { runServe } from "./mcp/daemon.js";
import { closeContext } from "./browser.js";
import { log } from "./log.js";
import { runTunnelUrl } from "./tunnel.js";

const cmd = process.argv[2];
const shutdown = new AbortController();
const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
if (process.platform === "win32") signals.push("SIGBREAK");

function stop(signal: NodeJS.Signals) {
  if (shutdown.signal.aborted) return;
  process.exitCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 149;
  shutdown.abort();
  if (cmd === "login") void closeContext().finally(() => process.exit());
}

for (const signal of signals) process.on(signal, stop);
try {
  await (cmd === "tunnel-url" ? runTunnelUrl() : cmd === "login" ? runLogin() : cmd === "serve" ? runServe(shutdown.signal) : runAgent(shutdown.signal));
  if (shutdown.signal.aborted && cmd !== "serve") process.exit();
} catch (e: any) {
  log("error fatal:", e?.stack ?? e);
  await closeContext();
  process.exit(1);
} finally {
  for (const signal of signals) process.off(signal, stop);
}
