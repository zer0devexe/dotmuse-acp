import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export { DOTS_NAME, parseMs, PROFILE_DIR, RESPONSE_TIMEOUT_MS } from "../../dist/browser.js";

const prewarmed = new Set();

export function getContext() {
  assert.fail("This fixture cannot open a real browser");
}

export function backend(kind) {
  return {
    supportsNewChat: true,
    async prewarm() {
      prewarmed.add(kind);
    },
    runTurn(_sessionId, _signal, run) {
      return run({
        isolated: true,
        async send(text, onChunk, signal) {
          if (kind === "chatgpt") {
            assert.match(text, /Saluda desde F\.R\.I\.D\.A\.Y$/);
            onChunk("Hola desde ");
            onChunk("F.R.I.D.A.Y");
          } else if (text.endsWith("Escribe el archivo de prueba")) {
            onChunk('```tool\n{"name":"write_file","path":"smoke.txt","content":"J.A.R.V.I.S"}\n```\n');
          } else if (text.startsWith("[dots-acp] Resultados de herramientas:")) {
            assert.match(text, /escrito smoke\.txt \(11 caracteres\)/);
            onChunk("Archivo escrito por J.A.R.V.I.S");
          } else if (text === "Espera a que cancele") {
            onChunk("Esperando cancelación");
            await assert.rejects(sleep(60_000, undefined, { signal }), { name: "AbortError" });
            return "cancelled";
          } else {
            assert.equal(text, "Continúa tras cancelar");
            onChunk("J.A.R.V.I.S continúa");
          }
          return "end_turn";
        },
      });
    },
  };
}

export async function closeContext() {
  await writeFile(join(process.env.DOTS_DATA_DIR, "browser-closed.json"), JSON.stringify([...prewarmed]));
}
