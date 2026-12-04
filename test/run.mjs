import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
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
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
