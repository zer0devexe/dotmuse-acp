import { homedir } from "node:os";
import { join } from "node:path";

export const DATA_DIR = process.env.DOTS_DATA_DIR ? process.env.DOTS_DATA_DIR : process.platform === "win32"
  // Local (not roaming) app data: browser profiles are large and machine-specific.
  ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "dots-acp")
  : join(homedir(), ".config", "dots-acp");

export const CONFIG_DIR = process.env.DOTS_CONFIG_DIR ?? DATA_DIR;
export const LOG_FILE = process.env.DOTS_LOG_FILE ?? join(DATA_DIR, "dots-acp.log");

export function browserProfileDir(dataDir: string, backend: "chatgpt" | "meta", override?: string) {
  return override || join(dataDir, backend === "meta" ? "meta-profile" : "profile");
}

export function browserCdpPort(backend: "chatgpt" | "meta", override?: string) {
  return Number(override) || (backend === "meta" ? 9334 : 9333);
}
