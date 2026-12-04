import { getContext, PROFILE_DIR, closeContext } from "./browser.js";
import { CHATGPT_URL } from "./selectors.js";
import { log } from "./log.js";

export async function runLogin() {
  log(`Abriendo navegador con perfil ${PROFILE_DIR}. Inicia sesión en ${CHATGPT_URL} y cierra la ventana al terminar.`);
  const ctx = await getContext(false, true);
  // Reuse only a freshly launched browser's blank tab; never navigate a tab another process is using.
  const pages = ctx.pages();
  const page = pages.length === 1 && pages[0].url() === "about:blank" ? pages[0] : await ctx.newPage();
  await page.goto(CHATGPT_URL);
  await page.bringToFront().catch(() => {});
  // Wait for the user to close the login tab or the whole window (works when attached to a shared browser too).
  await new Promise<void>((r) => {
    page.on("close", () => r());
    ctx.on("close", () => r());
    ctx.browser()?.on("disconnected", () => r());
  });
  await closeContext();
  log("Sesión guardada.");
}
