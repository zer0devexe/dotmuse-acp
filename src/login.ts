import { getContext, PROFILE_DIR, closeContext } from "./browser.js";
import { CHATGPT_URL } from "./selectors.js";
import { log } from "./log.js";

export async function runLogin() {
  log(`Abriendo navegador con perfil ${PROFILE_DIR}. Inicia sesión en ${CHATGPT_URL} y cierra la ventana al terminar.`);
  const ctx = await getContext(false, true);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(CHATGPT_URL);
  // Wait for the user to close the login tab or the whole window (works when attached to a shared browser too).
  await new Promise<void>((r) => { page.on("close", () => r()); ctx.on("close", () => r()); });
  await closeContext();
  log("Sesión guardada.");
}
