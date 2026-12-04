import { runAgent } from "./agent.js";
import { runLogin } from "./login.js";
import { runServe } from "./mcp/daemon.js";
import { log } from "./log.js";

const cmd = process.argv[2];
(cmd === "login" ? runLogin() : cmd === "serve" ? runServe() : runAgent()).catch((e) => {
  log("error fatal:", e?.stack ?? e);
  process.exit(1);
});
