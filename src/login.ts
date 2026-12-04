import { getContext, PROFILE_DIR, closeContext } from "./browser.js";
import { CHATGPT_URL } from "./selectors.js";
import { log } from "./log.js";

export async function runLogin() {
  log(`Abriendo navegador con perfil ${PROFILE_DIR}. Inicia sesión en ChatGPT y cierra la ventana al terminar.`);
  const ctx = await getContext(false, true);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(CHATGPT_URL);
  await new Promise<void>((r) => ctx.on("close", () => r()));
  await closeContext();
  log("Sesión guardada.");
}
