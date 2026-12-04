# dotmuse-acp

Usa tu **Dot de ChatGPT** (F.R.I.D.A.Y) y tu asistente de **Muse** (J.A.R.V.I.S) como agentes dentro de [T3 Code](https://t3.codes) o de cualquier cliente [ACP (Agent Client Protocol)](https://agentclientprotocol.com).

*English summary: an ACP agent that bridges your ChatGPT Dot and your muse.ai (Meta) assistant into T3 Code or any ACP client. Dots have no public API, so it either drives your own logged-in chatgpt.com session with Playwright, or uses OpenAI's official MCP Events. See the steps below.*

> ⚠️ **No oficial.** Dots no tiene API pública. El modo navegador automatiza tu propia sesión de chatgpt.com, lo que puede incumplir los Términos de OpenAI y poner en riesgo tu cuenta. Úsalo bajo tu responsabilidad. El modo **MCP Events** usa solo la vía oficial.

## Qué hace

- Un solo agente con dos asistentes en el selector de modelos: **F.R.I.D.A.Y** (tu Dot en chatgpt.com) y **J.A.R.V.I.S** (tu chat en muse.ai). Puedes cambiar entre ellos en el mismo chat; cada uno usa su propio navegador y perfil.
- Retoma sesiones anteriores y solo te devuelve las respuestas nuevas a cada mensaje, aunque el asistente envíe varios mensajes seguidos.

- Envía lo que escribes en T3 Code a tu Dot y te devuelve sus respuestas en streaming.
- Filtra las instrucciones internas que T3 Code añade a cada mensaje; tu Dot solo ve tu texto.
- Añade el comando **`/goal`** en T3 Code: `/goal <objetivo>` le da un objetivo al Dot, `/goal` pregunta cómo va y `/goal clear` lo cancela.
- Mantiene el navegador y el chat del Dot abiertos entre sesiones para responder rápido.

## Requisitos

- Node.js 20 o superior.
- Una cuenta de ChatGPT con Dots activado.
- Linux, macOS o Windows con entorno gráfico (Cloudflare bloquea el navegador oculto, así que se abre una ventana de Chromium).

## J.A.R.V.I.S (muse.ai)

Inicia sesión una vez en muse.ai con `DOTS_BACKEND=meta node bin/dots-acp.js login` (perfil en `~/.config/dots-acp/meta-profile`). Su ventana usa la clase `jarvis-acp`. `bin/jarvis-acp.js` arranca el agente con J.A.R.V.I.S como asistente por defecto.

## Instalación

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
npm install      # dependencias + Chromium de Playwright
npm run build
```

## 1. Iniciar sesión (una sola vez)

```bash
node bin/dots-acp.js login
```

Se abre Chromium. Inicia sesión en chatgpt.com a mano y **cierra la ventana** cuando veas tus chats. La sesión queda en `~/.config/dots-acp/profile`; el programa nunca ve tu contraseña.

## 2. Añadirlo a T3 Code

**Desde la interfaz:** Settings → Providers → añadir **ACP Registry**:

- **ACP source:** `Local command`
- **Executable override:** ruta absoluta a `bin/dots-acp.js` (por ejemplo `/home/tu-usuario/dots-acp/bin/dots-acp.js`)
- **Authentication method:** déjalo vacío

**O editando** `~/.t3/userdata/settings.json`, dentro de `providerInstances`:

```json
"mydot": {
  "driver": "acpRegistry",
  "displayName": "Mi Dot",
  "enabled": true,
  "config": {
    "source": "local",
    "commandPath": "/home/tu-usuario/dots-acp/bin/dots-acp.js"
  }
}
```

Otros clientes ACP (Zed, etc.): usa `node /ruta/a/dots-acp/bin/dots-acp.js` como comando del agente.

## Configuración

Por defecto abre **tu Dot principal** (`chatgpt.com/dots/home`). Variables de entorno opcionales:

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_NAME` | — | Nombre del Dot en la barra lateral, si tienes varios |
| `DOTS_CONVERSATION_URL` | — | URL directa del chat del Dot |
| `DOTS_QUIET_MS` | `20000` | Silencio tras el último mensaje antes de dar la respuesta por terminada (los Dots suelen mandar un "voy a mirarlo" y luego la respuesta) |
| `DOTS_TIMEOUT_MS` | `300000` | Tiempo máximo por respuesta |
| `DOTS_HEADLESS` | `0` | `1` para navegador oculto (Cloudflare suele bloquearlo) |
| `DOTS_PROFILE_DIR` | `~/.config/dots-acp/profile` | Perfil persistente de Chromium |

### Ocultar la ventana del navegador

Cloudflare bloquea el navegador sin ventana, así que se abre una ventana real con la clase `dots-acp` (la de `login` no la lleva, para que la veas). Puedes mandarla a un sitio oculto con una regla de tu gestor de ventanas. En **Hyprland** (Lua, por ejemplo Omarchy):

```lua
o.window("^dots-acp$", { workspace = "special:dots silent", no_initial_focus = true })
```

En sintaxis clásica de `hyprland.conf`: `windowrule = workspace special:dots silent, class:^(dots-acp)$`. En i3/Sway: `for_window [class="dots-acp"] move scratchpad`.

## Cómo funciona (modo navegador)

- `initialize` precarga el navegador y el chat del Dot.
- `session/prompt` limpia el texto, lo escribe, comprueba que se ha enviado y emite como `agent_message_chunk` lo que el Dot escribe **después** de tu mensaje. Termina cuando no llega nada nuevo durante `DOTS_QUIET_MS`.
- Todas las sesiones comparten una pestaña, así que los turnos van de uno en uno.
- `session/cancel` pulsa el botón de parar si existe.
- Los logs van a stderr; stdout es solo el canal ACP.

ChatGPT cambia su HTML a menudo. Todos los selectores están en [`src/selectors.ts`](src/selectors.ts) (notas en [`notes/selectors.md`](notes/selectors.md)). Si algo se rompe, ajústalos, `npm run build` y prueba. ¡Los PR son bienvenidos!

---

## Modo oficial: MCP Events (`DOTS_TRANSPORT=mcp-events`)

Sin automatizar el navegador. `dots-acp serve` es un servidor MCP que anuncia la capacidad `events` de [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events). Tu Dot se suscribe al evento `t3.prompt`; cuando escribes en T3 Code, el daemon le envía el evento firmado (Standard Webhooks) y el Dot responde llamando a la herramienta `t3_reply`.

```
T3 Code ──ACP──▶ dots-acp (DOTS_TRANSPORT=mcp-events) ──IPC 127.0.0.1:8788──▶ dots-acp serve
                                                                              │  ▲
                                                     webhook t3.prompt (HTTPS) ▼  │ tools/call t3_reply
                                                                 ChatGPT / tu Dot (vía túnel HTTPS)
```

1. **Arranca el daemon:** `node bin/dots-acp.js serve`. La primera vez genera un token en `~/.config/dots-acp/mcp-token` y muestra `http://127.0.0.1:8787/mcp/<token>`.
2. **Publícalo por HTTPS**, por ejemplo con Cloudflare Tunnel: `cloudflared tunnel --url http://127.0.0.1:8787`. Expón **solo** el 8787, nunca el 8788 (IPC local sin autenticación). El token de la ruta es el secreto.
3. **En ChatGPT:** Ajustes → Apps y conectores → añade un servidor MCP con `https://<tu-host>/mcp/<token>` y actívalo para tu Dot. Comprueba la suscripción con `curl -s http://127.0.0.1:8788/status`.
4. **Dile una vez a tu Dot:**
   > Cuando recibas un evento `t3.prompt`, trata su campo `text` como un mensaje mío desde T3 Code y respóndelo llamando a `t3_reply` con el mismo `sessionId` y `turnId`. Puedes enviar partes con `done:false`; la última llamada debe llevar `done:true`. Responde siempre por `t3_reply`, no en el chat.
5. **En T3 Code**, usa como ejecutable `env DOTS_TRANSPORT=mcp-events node /ruta/a/dots-acp/bin/dots-acp.js`, o define `DOTS_TRANSPORT=mcp-events` en el entorno del provider.

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_TRANSPORT` | (navegador) | `mcp-events` para este modo |
| `DOTS_MCP_PORT` / `DOTS_MCP_HOST` | `8787` / `127.0.0.1` | Endpoint MCP |
| `DOTS_MCP_TOKEN` | generado | Token (ruta `/mcp/<token>` o `Authorization: Bearer`) |
| `DOTS_IPC_PORT` | `8788` | IPC local |
| `DOTS_CONFIG_DIR` | `~/.config/dots-acp` | Token y suscripciones |

MCP Events solo está disponible en chats Work de ChatGPT y en Dots, y ChatGPT puede pedir aprobación manual para las llamadas a herramientas.

## Tests

```bash
npm test
```

Incluye pruebas de conformidad ACP por stdio (con `DOTS_ACP_FAKE=1`, sin navegador), del filtrado de mensajes y `/goal`, y del firmado y flujo de MCP Events.

## Licencia

MIT. Proyecto no afiliado a OpenAI ni a T3 Code.
