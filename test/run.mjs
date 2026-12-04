import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const suites = [
  [join(root, "dist", "__tests__"), ".test.js"],
  [join(root, "test"), ".test.mjs"],
];
const files = suites.flatMap(([dir, suffix]) =>
  readdirSync(dir).filter((name) => name.endsWith(suffix)).map((name) => join(dir, name)),
);
const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
  env: {
    ...process.env,
    DOTS_DATA_DIR: process.env.DOTS_DATA_DIR || join(tmpdir(), "dots-acp-test-data"),
    DOTS_LOG_FILE: process.env.DOTS_LOG_FILE || "0",
  },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
