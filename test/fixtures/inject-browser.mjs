import { register } from "node:module";
import { isMainThread } from "node:worker_threads";

// Node evaluates this module as a preload and again in its loader thread.
if (isMainThread) register(import.meta.url);

const agentBrowser = new URL("../../dist/browser.js", import.meta.url).href;
const fakeBrowser = new URL("./fake-browser.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url === agentBrowser && context.parentURL !== fakeBrowser) {
    return { ...resolved, url: fakeBrowser };
  }
  return resolved;
}
