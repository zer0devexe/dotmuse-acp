import { IPC_PORT } from "./daemon.js";

/** Ask the daemon to deliver a prompt and yield reply chunks until done. */
export async function* promptViaDaemon(sessionId: string, turnId: string, text: string, signal: AbortSignal, port = IPC_PORT): AsyncGenerator<{ text: string; done: boolean }> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/prompt`, {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, turnId, text }),
    });
  } catch (e: any) {
    if (signal.aborted) return;
    throw new Error(`No se puede contactar con el daemon (¿está corriendo 'dots-acp serve'?): ${e?.message ?? e}`);
  }
  if (!res.ok || !res.body) throw new Error(`daemon respondió ${res.status}`);
  const dec = new TextDecoder(); let buf = "";
  try {
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.error) throw new Error(m.error);
        yield m;
        if (m.done) return;
      }
    }
  } catch (e: any) { if (signal.aborted) return; throw e; }
}
