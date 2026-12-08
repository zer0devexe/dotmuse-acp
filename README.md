![dotmuse-acp — Conector ACP y MCP para Dot y Muse](docs/banner.svg)

# dotmuse-acp

Lleva tus asistentes personales de la web a [T3 Code](https://t3.codes) o a cualquier cliente [ACP (Agent Client Protocol)](https://agentclientprotocol.com):

- **Dot**: tu **Dot de ChatGPT** (chatgpt.com/dots).
- **Muse**: tu asistente de **Muse** (muse.ai, de Meta).

Los dos viven en un solo agente y se eligen en el selector de modelos, igual que eliges modelo con Claude. Puedes cambiar de uno a otro en el mismo chat y ponerles el nombre que quieras (ver [Nombres](#nombres)).

*English summary: one ACP agent that brings your ChatGPT Dot and your muse.ai assistant into T3 Code or any ACP client, selectable from the model picker. Neither has a public API, so it drives your own logged-in browser sessions with Playwright. For Dots there is also an official mode through OpenAI's MCP Events.*

> ⚠️ **No oficial.** Ni Dots ni Muse tienen API pública. El modo navegador automatiza tus propias sesiones de chatgpt.com y muse.ai, lo que puede incumplir sus términos de uso y poner en riesgo tus cuentas. Úsalo bajo tu responsabilidad. El modo **MCP Events** (solo Dots) usa únicamente la vía oficial.

## Qué hace

- **Dos asistentes, un agente:** Dot y Muse aparecen como modelos del mismo proveedor. Cada uno usa su propio navegador y perfil, y solo se abre cuando lo eliges.
- **Respuestas completas:** los asistentes suelen mandar varios mensajes seguidos ("voy a mirarlo…" y luego la respuesta). El agente los recoge todos y da el turno por terminado cuando la propia página deja de mostrar que está escribiendo.
- **Solo lo nuevo:** te devuelve únicamente lo que el asistente escribe después de tu mensaje, aunque el chat tenga historial.
- **Retoma sesiones:** T3 Code puede volver a abrir un chat anterior; el agente reabre la conversación web guardada de esa sesión (o se reengancha al Dot).
- **Mensajes limpios:** quita las instrucciones internas que T3 Code añade a cada mensaje y, al cambiar de modelo en mitad de un chat, el resumen del hilo. El asistente solo ve tu texto.
- **`/goal`:** `/goal <objetivo>` le da un objetivo, `/goal` pregunta cómo va y `/goal clear` lo cancela.
- **Sesiones aisladas y turnos sin mezclar:** varios chats comparten el mismo navegador sin abrir ventanas nuevas. El navegador se lanza como proceso independiente y todos los procesos se conectan a él; sigue abierto mientras quede algún chat conectado y lo cierra el último en salir. En Muse intenta abrir un chat aparte por sesión y recordar su URL; cuando varias sesiones comparten conversación (como ocurre con Dot), cada turno completo —incluyendo todas sus rondas de herramientas— se serializa de principio a fin.

## Seguridad

- **Datos privados:** perfiles del navegador, log y tokens viven en `~/.config/dots-acp` (Linux/macOS) o `%LOCALAPPDATA%\dots-acp` (Windows), accesibles solo por tu usuario (permisos 0700/0600 o ACL con `icacls`).
- **Log sin contenido:** por defecto no guarda el texto de tus mensajes ni los parámetros que envía el cliente. `DOTS_DEBUG=1` activa el detalle completo y `last-prompt.txt` solo para depurar.
- **Navegador compartido:** el puerto de depuración solo escucha en `127.0.0.1`. El proceso que abre el navegador guarda su dirección de conexión (aleatoria en cada arranque) en un archivo privado del perfil y los demás procesos solo se conectan a esa dirección. Aun así, cualquier programa que ejecutes con tu usuario podría conectarse a ese puerto: no ejecutes software en el que no confíes con tu sesión abierta.
- **Omarchy/Hyprland:** reglas que ocultan las ventanas, impiden que roben el foco y las excluyen al compartir pantalla, con instalador en [`integrations/omarchy/`](integrations/omarchy/README.md).
- **Windows:** instalación y configuración en [`docs/windows.md`](docs/windows.md).
- **MCP, túnel HTTPS y varios dispositivos:** guía rápida paso a paso con `cloudflared`, `systemd` y configuración multi-equipo en [`docs/mcp-tunnel.md`](docs/mcp-tunnel.md).

## Requisitos

- Node.js 20 o superior y [pnpm](https://pnpm.io) (`corepack enable` lo activa).
- Una cuenta de ChatGPT con Dots activado y/o una cuenta de muse.ai.
- Linux, macOS o Windows con entorno gráfico. Cloudflare bloquea el navegador oculto en chatgpt.com, así que se abre una ventana real de Chromium (puedes ocultarla, ver abajo).

## Instalación

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
pnpm install     # dependencias + Chromium de Playwright
pnpm build
```

## 1. Iniciar sesión (una vez por asistente)

```bash
node bin/dots-acp.js login                     # Dot: chatgpt.com
DOTS_BACKEND=meta node bin/dots-acp.js login   # Muse: muse.ai
```

Se abre Chromium. Inicia sesión a mano y **cierra la ventana** cuando veas tus chats. Las sesiones quedan en `~/.config/dots-acp/profile` (ChatGPT) y `~/.config/dots-acp/meta-profile` (Muse). El programa nunca ve tus contraseñas.

## 2. Añadirlo a T3 Code

**Desde la interfaz:** Settings → Providers → añadir **ACP Registry**:

- **ACP source:** `Local command`
- **Executable override:** ruta absoluta a `bin/dots-acp.js` (por ejemplo `/home/tu-usuario/dotmuse-acp/bin/dots-acp.js`)
- **Authentication method:** déjalo vacío

**O editando** `~/.t3/userdata/settings.json`, dentro de `providerInstances`:

```json
"dotmuse": {
  "driver": "acpRegistry",
  "displayName": "DotMuse",
  "enabled": true,
  "config": {
    "source": "local",
    "commandPath": "/home/tu-usuario/dotmuse-acp/bin/dots-acp.js"
  }
}
```

En el selector de modelos aparecerán **Dot** y **Muse** (o los nombres que configures). T3 Code muestra en la chapa las iniciales del `displayName` del proveedor y un solo color para todos sus modelos.

`bin/muse-acp.js` es el mismo agente con Muse como asistente por defecto, por si prefieres tenerlo como proveedor aparte.

Otros clientes ACP (Zed, etc.): usa `node /ruta/a/dotmuse-acp/bin/dots-acp.js` como comando del agente.

## Configuración

Por defecto Dot abre **tu Dot principal** (`chatgpt.com/dots/home`) y Muse abre `muse.ai`. Variables de entorno opcionales:

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_BACKEND` | `chatgpt` | Asistente por defecto: `chatgpt` (Dot) o `meta` (Muse) |
| `DOTS_DOT_NAME` / `DOTS_MUSE_NAME` | `Dot` / `Muse` | Nombres en el selector de modelos (también en `config.json`) |
| `DOTS_NAME` | — | Nombre del Dot en la barra lateral, si tienes varios |
| `DOTS_CONVERSATION_URL` | — | URL directa del chat (asistente por defecto) |
| `DOTS_MUSE_NEW_CHAT_URL` | — | Opcional: URL que abre un chat nuevo vacío en Muse si no se encuentra el botón "+" |
| `DOTS_SETTLE_MS` | `4000` | Periodo de gracia tras apagarse el indicador de "escribiendo" antes de cerrar el turno |
| `DOTS_CONTINUATION_MS` | `20000` | Espera extendida si el último mensaje acaba en `:` o en una frase pendiente ("voy a…", "compruebo…", "déjame…") |
| `DOTS_QUIET_MS` | `20000` | Espera sin mensajes nuevos si la página no muestra indicador |
| `DOTS_TIMEOUT_MS` | `300000` | Tiempo máximo por respuesta |
| `DOTS_HEADLESS` | `1` | Navegador oculto en segundo plano (UA normal para Cloudflare); `0` para ventana visible |
| `DOTS_PROFILE_DIR` | `~/.config/dots-acp/profile` | Perfil de Chromium (asistente por defecto) |
| `DOTS_CDP_PORT` | `9333` / `9334` | Puerto local para compartir el navegador entre procesos |
| `DOTS_LOG_FILE` | `~/.config/dots-acp/dots-acp.log` | Log de depuración (`0` lo desactiva) |
| `DOTS_DEBUG` | `0` | `1` registra prompts y parámetros completos (solo para depurar) |

### Nombres

Ponles el nombre que quieras en el selector de modelos con `config.json` dentro de la carpeta de datos (`~/.config/dots-acp/config.json` o `%LOCALAPPDATA%\dots-acp\config.json`):

```json
{ "names": { "dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S" } }
```

O con `DOTS_DOT_NAME` y `DOTS_MUSE_NAME`. Los identificadores de modelo son siempre `dot` y `muse`.

### Ocultar las ventanas del navegador

Cada asistente abre una ventana real con su propia clase: `dots-acp` (Dot) y `muse-acp` (Muse). La de `login` no la lleva, para que la veas. Mándalas a un sitio oculto con una regla de tu gestor de ventanas. En **Hyprland** (Lua, por ejemplo Omarchy):

```lua
o.window("^dots-acp$", { workspace = "special:dots silent", no_initial_focus = true })
o.window("^muse-acp$", { workspace = "special:dots silent", no_initial_focus = true })
```

En sintaxis clásica de `hyprland.conf`: `windowrule = workspace special:dots silent, class:^(dots-acp|muse-acp)$`. En i3/Sway: `for_window [class="dots-acp|muse-acp"] move scratchpad`.

Para reglas endurecidas (con `no_screen_share`, bloqueo de foco/activación e instalador automático para Omarchy), ver [`integrations/omarchy/README.md`](integrations/omarchy/README.md).

## Cómo funciona (modo navegador)

- `initialize` precarga el navegador del asistente por defecto (sin tocar pestañas de otro proceso ni crear chats vacíos).
- `session/new`, `session/load` y `session/resume` anuncian Dot y Muse como modelos; `session/set_config_option` (o `session/set_model`) cambia el asistente de esa sesión.
- **Aislamiento por sesión (`(sesión ACP, asistente)`):**
  - **Muse (`muse.ai`):** abre una pestaña propia por sesión, intenta crear un chat nuevo / *side chat* (`metaSelectors.newChatButton` / `sidebarToggle` en [`src/selectors.ts`](src/selectors.ts)) y guarda la URL de esa conversación en `conversations.json` (permisos `0600`) para volver a ella en `session/load` y `session/resume`. Si la web cambia y no encuentra el botón de chat nuevo, cae de forma segura a la conversación compartida con serialización de turnos completos (en el log: `no pude iniciar un chat nuevo … (no_button)`). Los selectores buscan el "+" de la barra lateral por nombre accesible (`New chat`, `Nuevo chat`, `Create`…), `data-testid`, enlace o icono, y eligen "Chat" si abre un menú de creación. Si sabes que una URL abre siempre un chat vacío, puedes activarla con `DOTS_MUSE_NEW_CHAT_URL` (p. ej. `https://muse.ai/`): solo se acepta si la página no muestra ningún mensaje durante unos segundos.
  - **Limitación de ChatGPT Dot (`chatgpt.com/dots`):** a diferencia de los chats normales de ChatGPT (`/c/<id>`), un Dot tiene **una única conversación continua** (`chatgpt.com/dots/home`) y no ofrece un botón de "nuevo chat" independiente por sesión. Por eso las sesiones ACP que usan el mismo Dot comparten historial en esa conversación. Para evitar interferencias, `dots-acp` serializa el **turno completo del `agentLoop`** (mensaje inicial + todas las rondas de herramientas y permisos hasta terminar o cancelar) tanto dentro del mismo proceso como entre varios procesos que comparten navegador (mediante un archivo de bloqueo privado en el perfil), y avisa al Dot con la carpeta del proyecto cuando cambia la sesión activa.
  - Si defines `DOTS_CONVERSATION_URL`, todas las sesiones de ese asistente usan esa URL fija con serialización de turnos completos.
- `session/prompt` limpia el texto, apunta los mensajes que ya hay en pantalla, escribe y envía, y emite como `agent_message_chunk` solo los mensajes nuevos. Termina cuando el indicador de "escribiendo" de la página se apaga y pasa `DOTS_SETTLE_MS` sin cambios.
- `session/cancel` cancela de inmediato si la sesión está esperando turno o aprobación de herramienta, o pulsa el botón de parar si está respondiendo.
- Los logs van a stderr y al archivo de log; stdout es solo el canal ACP.

Las webs cambian su HTML a menudo. Todos los selectores están en [`src/selectors.ts`](src/selectors.ts), separados para ChatGPT y Muse (notas en [`notes/selectors.md`](notes/selectors.md)). Si algo se rompe, ajústalos, `pnpm build` y prueba. ¡Los PR son bienvenidos!

---

## Modo oficial para Dots: MCP Events (`DOTS_TRANSPORT=mcp-events`)

Solo para Dots y sin automatizar el navegador. `dots-acp serve` es un servidor MCP que anuncia la capacidad `events` de [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events). Tu Dot se suscribe al evento `t3.prompt`; cuando escribes en T3 Code, el daemon le envía el evento firmado (Standard Webhooks) y el Dot responde llamando a la herramienta `t3_reply`.

```
T3 Code ──ACP──▶ dots-acp (DOTS_TRANSPORT=mcp-events) ──IPC 127.0.0.1:8788──▶ dots-acp serve
                                                                              │  ▲
                                                     webhook t3.prompt (HTTPS) ▼  │ tools/call t3_reply
                                                                 ChatGPT / tu Dot (vía túnel HTTPS)
```

> Guía rápida con instalación como servicio (`systemd --user`), Cloudflare Tunnel fijo/rápido y uso en varios equipos: [`docs/mcp-tunnel.md`](docs/mcp-tunnel.md).

1. **Arranca el daemon:** `node bin/dots-acp.js serve`. La primera vez genera un token en `~/.config/dots-acp/mcp-token` y muestra `http://127.0.0.1:8787/mcp/<token>`.
2. **Publícalo por HTTPS**, por ejemplo con Cloudflare Tunnel: `cloudflared tunnel --url http://127.0.0.1:8787`. Expón **solo** el 8787. El 8788 queda en loopback y usa su propio token IPC.
3. **En ChatGPT:** Ajustes → Apps y conectores → añade un servidor MCP con `https://<tu-host>/mcp/<token>`, pulsa **Connect** y actívalo para tu Dot. Puedes comprobar la suscripción con `GET /status` en `127.0.0.1:8788` y la cabecera `Authorization: Bearer <token-IPC>`.
4. **Dile una vez a tu Dot:**
   > Cuando recibas un evento `t3.prompt`, trata su campo `text` como un mensaje mío desde T3 Code y respóndelo llamando a `t3_reply` con el mismo `sessionId` y `turnId`. Puedes enviar partes con `done:false`; la última llamada debe llevar `done:true`. Responde siempre por `t3_reply`, no en el chat.
5. **En T3 Code**, usa como ejecutable `env DOTS_TRANSPORT=mcp-events node /ruta/a/dotmuse-acp/bin/dots-acp.js`, define `DOTS_TRANSPORT=mcp-events` en el entorno del provider, o añade `"transport": "mcp-events"` en `~/.config/dots-acp/config.json` **solo después** de que `GET /status` devuelva `"subscriptions": 1` (o más; `DOTS_TRANSPORT` tiene prioridad).

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_TRANSPORT` | (navegador) | `mcp-events` para este modo |
| `DOTS_MCP_PORT` / `DOTS_MCP_HOST` | `8787` / `127.0.0.1` | Endpoint MCP |
| `DOTS_MCP_TOKEN` | generado | Token de al menos 24 caracteres (ruta `/mcp/<token>` o `Authorization: Bearer`) |
| `DOTS_IPC_PORT` | `8788` | IPC local |
| `DOTS_IPC_TOKEN` | generado en `ipc-token` | Token del IPC local; el agente y el daemon deben compartir la carpeta de configuración o este valor |
| `DOTS_CONFIG_DIR` | `~/.config/dots-acp` | Token y suscripciones |

MCP Events solo está disponible en chats Work de ChatGPT y en Dots, y ChatGPT puede pedir aprobación manual para las llamadas a herramientas.

### Varios dispositivos

- **Un conector y un túnel por equipo:** crea un conector MCP distinto en ChatGPT para cada máquina (`dots-acp (pc)`, `dots-acp (portatil)`…), cada uno con su propio subdominio/túnel y su `mcp-token`.
- **Nunca compartas el mismo hostname en dos PCs activos a la vez:** las sesiones, `toolToken`, IPC y `subscriptions.json` son locales a cada daemon.
- **Instruye a tu Dot para no mezclar equipos:** indícale que responda con `t3_reply` y ejecute las herramientas del **mismo conector MCP** que emitió cada `t3.prompt`.
- **Turnos secuenciales:** un Dot tiene un único chat continuo; evita enviar dos turnos simultáneos al mismo instante desde dos dispositivos distintos.
- **Muse va aparte:** funciona con navegador local en cada equipo y no necesita túnel ni conectores MCP. Ver la guía completa en [`docs/mcp-tunnel.md`](docs/mcp-tunnel.md).

## Friday con herramientas MCP

Este modo usa el navegador para enviar el prompt a tu Dot de ChatGPT y el conector MCP para las herramientas del proyecto. T3 Code sigue mostrando las llamadas y pidiendo los permisos necesarios.

1. Arranca `dots-acp serve` o `node bin/dots-acp.js serve` desde el repo. Usa el token de `mcp-token` en la carpeta de configuración o el valor de `DOTS_MCP_TOKEN` si lo has definido.
2. Abre un túnel HTTPS al puerto MCP, por ejemplo `cloudflared tunnel --url http://127.0.0.1:8787`. Publica solo el puerto 8787 y trata la URL que incluye el token como una credencial. El IPC autenticado queda en `127.0.0.1:8788`.
3. Añade el conector MCP en ChatGPT con `https://<tu-host>/mcp/<token>` y habilítalo para Friday.
4. Define `DOTS_MCP_TOOLS=1` en el entorno del agente ACP en T3 Code, deja el transporte en modo navegador (valor por defecto) y selecciona Friday. El agente y el daemon deben compartir el token IPC, ya sea mediante la misma carpeta de configuración o `DOTS_IPC_TOKEN`.

En cada turno, el agente envía a Friday el `sessionId` que debe usar con `list_dir`, `read_file`, `search`, `write_file`, `edit_file`, `run` y `gh`, además de `delegate` y `delegate_status` (ver [Trabajo en equipo](#trabajo-en-equipo-delegate)). El registro habilita el acceso a la carpeta activa durante ese turno. Los permisos pendientes caducan a los 5 minutos por defecto y se rechazan cuando termina o se cancela el turno. Cada llamada admite hasta 64 KiB de argumentos.

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_MCP_TOOLS` | detección automática | `1` requiere un daemon accesible. `0` desactiva el modo nativo para el agente. Sin valor, Friday usa este modo cuando puede registrar la sesión por IPC. |
| `DOTS_MCP_TOOL_QUIET_MS` | `20000` | Tiempo mínimo de espera tras la última actividad de una herramienta MCP antes de dar el turno por terminado. |
| `DOTS_MCP_PERMISSION_TIMEOUT_MS` | `300000` | Tiempo máximo para responder a un permiso, configurado en el daemon. |

## Tests

```bash
pnpm test
```

Incluye pruebas de conformidad ACP por stdio (con `DOTS_ACP_FAKE=1`, sin navegador), de aislamiento de sesiones y serialización del `agentLoop` (con navegador simulado), de herramientas y permisos, del filtrado de mensajes y `/goal`, de MCP Events y herramientas MCP con puertos locales aleatorios, y de `delegate` de principio a fin con un asistente simulado con guion.

## Licencia

MIT. Proyecto no afiliado a OpenAI, Meta ni T3 Code.

## Modo agente: acceso a tus proyectos y GitHub

Dot y Muse pueden leer y editar el proyecto abierto en T3 Code, ejecutar comandos y usar GitHub con tu `gh`. En el modo de herramientas por texto, escriben bloques ```` ```tool {json} ``` ````. El agente ejecuta esos bloques en la carpeta de la sesión y devuelve sus resultados. Friday también puede usar el [conector MCP](#friday-con-herramientas-mcp).

- **Sin permiso:** `list_dir`, `read_file`, `search` y `gh` de solo lectura (`pr list`, `issue view`, `search`…).
- **Con permiso** (T3 Code te pregunta, con opción "permitir siempre en este chat"): `write_file`, `edit_file`, `run` y el resto de `gh` (`pr create`, `api`…).
- Las rutas no pueden salir de la carpeta del proyecto.

| Variable | Por defecto | |
|---|---|---|
| `DOTS_TOOLS` | `1` | `0` desactiva el modo agente |
| `DOTS_MAX_TOOL_STEPS` | `25` | Rondas máximas de herramientas por mensaje |
| `DOTS_TOOL_OUTPUT_CHARS` | `12000` | Tamaño máximo de cada resultado |
| `DOTS_TOOL_TIMEOUT_MS` | `120000` | Tiempo máximo de cada comando |

## Trabajo en equipo: `delegate`

Desde un chat con un solo asistente, Friday o Jarvis pueden encargarle una subtarea al otro (o Jarvis a sí mismo, si Muse abre un chat nuevo), sin que tengas que abrir otro chat ni pasar por Claude. Por ejemplo, "Jarvis: escribe la API en `src/api` mientras yo hago los modelos" o "Friday: revisa mi cambio en `src/db.ts`".

- **`delegate {"assistant": "friday" | "jarvis", "task": "...", "wait"?: true}`**: con `wait: true` (por defecto), el asistente espera y recibe la respuesta final del encargado. Con `wait: false` recibe un id (`d1`, `d2`…) y sigue trabajando.
- **`delegate_status {"id"?, "wait"?}`**: devuelve el estado (en cola, trabajando, terminado, cancelado, tiempo agotado) o el resultado de un encargo. Con `"wait": true` espera a que termine. Sin `id`, lista los encargos del chat.

**Cómo funciona.** El encargado trabaja en la misma carpeta que el chat que delega, en una sesión interna nueva y con su propia conversación web. Usa sus herramientas habituales: bloques ```` ```tool ```` en el caso de Jarvis y el conector MCP en el de Friday. Sus llamadas a herramientas y sus permisos aparecen en tu chat con su nombre delante, por ejemplo `J.A.R.V.I.S › run: pytest`. Su texto no se mezcla con la respuesta: el asistente que delega lo recibe como resultado de la herramienta.

**El turno no termina con encargos en marcha.** Si el asistente da su respuesta final mientras alguno de sus encargos sigue en cola o trabajando, o terminó sin que recogiera el resultado, el turno sigue abierto: el chat muestra una llamada "Esperando encargos: d1 → …" con el progreso, y cuando acaban se le envía al asistente `[dots-acp] Encargos terminados: <resultados>. Integra, verifica (ejecuta tests) y termina el trabajo.` para que continúe en el mismo turno (hasta 4 rondas; después los resultados se muestran directamente). Así los permisos de los encargados siempre llegan con un turno vivo en T3 Code. La espera ocurre fuera de la conversación web del asistente, para que un encargo que la necesite pueda usarla.

**Permisos.** `delegate` pide permiso (tipo *other*) y muestra la tarea. Si eliges "Permitir siempre delegate en este chat", no vuelve a preguntar. Las respuestas de "permitir siempre" que des en el chat también valen para sus encargados. `delegate_status` no pide permiso. Si T3 Code rechaza una petición de permiso de un encargado porque el chat no tiene un turno activo, el encargado espera al siguiente turno del chat en vez de fallar; si la petición falla por otro motivo, el encargado recibe "no se pudo pedir permiso… (no es un rechazo)" y sigue con lo demás.

**Límites.**

- **Profundidad 1:** un encargado no puede delegar. Si lo intenta, recibe un error sin que se te pregunte nada.
- **Simultaneidad:** como máximo 2 encargos en marcha o en cola por chat (`DOTS_DELEGATE_MAX_ACTIVE`).
- **Tiempo:** cada encargo se cancela pasados 20 minutos (`DOTS_DELEGATE_TIMEOUT_MS`).
- **Cancelación:** cancelar el chat (Stop en T3 Code) cancela también sus encargos, tanto los que estaba esperando como los lanzados con `wait: false`. Cerrar el agente también los cancela.
- **Conversación compartida:** si el asistente encargado no puede abrir una conversación propia, como ocurre con el Dot de ChatGPT o con Muse cuando falla el chat nuevo, sus encargos esperan su turno y se ejecutan en serie. El resultado lo indica con una nota. Delegarse a sí mismo con la conversación compartida (Friday siempre; Jarvis si Muse no abrió un chat nuevo) se rechaza, con o sin `wait`, sin preguntarte: el encargo no empezaría hasta acabar el turno. El mensaje le pide que lo haga él mismo o se lo encargue al otro asistente. En modo MCP Events, los turnos de Friday también se ejecutan de uno en uno dentro de cada proceso.

**Friday por MCP.** El daemon publica `delegate` y `delegate_status` en `tools/list`, junto al resto de herramientas y con el mismo `toolToken`. El daemon pide el permiso como siempre y luego pasa la llamada por IPC al proceso ACP de la sesión, que es quien arranca la sesión interna. Si el conector de ChatGPT corta una llamada larga con `wait: true`, el encargo sigue en marcha y Friday puede recogerlo con `delegate_status`. Con `wait: false` debe recoger los resultados con `delegate_status` antes de responder; si no lo hace, el turno espera igualmente y se los envía. El agente ACP y el daemon tienen que ser de esta versión. Con un daemon antiguo, `delegate` no aparece. Con un agente antiguo, el daemon responde que no está disponible.

| Variable | Por defecto | |
|---|---|---|
| `DOTS_DELEGATE_TIMEOUT_MS` | `1200000` (20 min) | Tiempo máximo de cada encargo |
| `DOTS_DELEGATE_MAX_ACTIVE` | `2` | Encargos simultáneos por chat |
