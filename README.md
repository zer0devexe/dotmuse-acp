[![CI](https://github.com/zer0devexe/dotmuse-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/zer0devexe/dotmuse-acp/actions/workflows/ci.yml)

![dotmuse-acp — Conector ACP y MCP para Dot y Muse](docs/banner.svg)

# dotmuse-acp

Usa tus asistentes de **ChatGPT Dot** (`chatgpt.com/dots`) y **Muse** (`muse.ai`, Meta) dentro de [T3 Code](https://t3.codes) o cualquier cliente [ACP](https://agentclientprotocol.com) desde un único agente y selector de modelos.

*English: one ACP agent bringing your ChatGPT Dot and Meta Muse into T3 Code or any ACP client, via headless Playwright or OpenAI's official MCP Events (Dot).*

> ⚠️ **No oficial.** El modo navegador automatiza tus sesiones web locales bajo tu responsabilidad. El modo **MCP Events** (solo Dot) usa únicamente la vía oficial.

## Qué ofrece

- **Dos asistentes en un proveedor:** cambia entre **Dot** (`friday`) y **Muse** (`jarvis`) en el mismo chat y personaliza sus nombres e IDs desde `config.json`.
- **Modo agente con permisos:** lectura (`list_dir`, `read_file`, `search`, `gh` solo lectura) y escritura/comandos (`write_file`, `edit_file`, `run`, `gh`) acotados al proyecto, con protección de archivos sensibles y aprobación interactiva en T3 Code.
- **Trabajo en equipo (`delegate`):** F.R.I.D.A.Y y J.A.R.V.I.S pueden encargarse subtareas entre sí (`delegate` / `delegate_status`), con sus acciones y permisos visibles en tu chat y el turno abierto hasta recoger resultados.
- **MCP Events oficial (Dot):** `dots-acp serve` envía eventos firmados `t3.prompt` (con `data.toolToken` por turno), recibe respuestas por `t3_reply` y expone herramientas nativas MCP, sin navegador.
- **Privado y discreto:** perfiles, logs (sin prompts por defecto) y tokens viven en `~/.config/dots-acp` (`0700`/`0600`, o `%LOCALAPPDATA%\dots-acp` con ACL en Windows), con Chromium compartido en modo headless por defecto (`DOTS_HEADLESS=1`).

---

## Diagnóstico local

Ejecuta `dots-acp doctor` para comprobar Node.js, el ejecutable de Chromium, el acceso CDP de Dot y Muse, el IPC del daemon MCP, el archivo `mcp-token`, las suscripciones caducadas en disco y el tamaño del log.

El comando lee el estado local sin crear archivos, iniciar procesos ni limpiar suscripciones. Un navegador cerrado aparece como CDP inaccesible, incluso si Chromium está instalado. La presencia del almacén de cookies indica que el perfil se ha inicializado. Para confirmar que la sesión sigue vigente, abre el perfil con `dots-acp login` o `muse-acp login`. En Windows, el diagnóstico comprueba el archivo del token sin validar su ACL.

Usa `dots-acp doctor --json` para obtener un objeto con `ok` y `checks`. Cada comprobación tiene `id`, `status` (`OK` o `FALLO`), `detail` y, si falla, `advice`. El comando devuelve 0 si pasan todas las comprobaciones, 1 si alguna falla y 2 si recibe argumentos inválidos.

## Instalación e inicio rápido

Requiere **Node.js 20.19+, 22.13+ o 24+** (el runtime funciona en Node 20+, pero desarrollo y `pnpm run lint` con ESLint 10 exigen `^20.19.0 || ^22.13.0 || >=24`) y **[pnpm](https://pnpm.io)** (`corepack enable`). En Windows, consulta además [`docs/windows.md`](docs/windows.md).

### 1. Clonar, instalar y compilar

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
pnpm install     # dependencias + Chromium de Playwright
pnpm build
```

*(Ejecuta `node bin/dots-acp.js --help` para ver los subcomandos y variables principales.)*

### 2. Iniciar sesión (una vez por asistente)

```bash
node bin/dots-acp.js login                     # Dot (chatgpt.com)
DOTS_BACKEND=meta node bin/dots-acp.js login   # Muse (muse.ai)
```

Inicia sesión en el Chromium que se abre y cierra la pestaña o la ventana al ver tus chats. Las sesiones se guardan en `~/.config/dots-acp/profile` (Dot) y `~/.config/dots-acp/meta-profile` (Muse). *(Si ya había un chat de T3 Code usando el navegador oculto, ciérralo antes de ejecutar `login`.)*

### 3. Añadir a T3 Code (u otro cliente ACP)

En **Settings → Providers → añadir ACP Registry**:

- **ACP source:** `Local command`
- **Executable override:** ruta absoluta a `bin/dots-acp.js` (o `bin\dots-acp.cmd` en Windows)
- **Authentication method:** vacío

*(Usa `bin/muse-acp.js` / `bin\muse-acp.cmd` si quieres que Muse sea el asistente predeterminado o tenerlo como proveedor aparte. En otros clientes ACP como Zed, usa `node /ruta/a/dotmuse-acp/bin/dots-acp.js`.)*

---

## Configuración

Las variables de entorno `DOTS_*` tienen prioridad sobre `config.json` cuando ambas fijan lo mismo (por ejemplo, `DOTS_TRANSPORT`). La tabla siguiente recoge todas las variables `DOTS_*` usadas en `src/` (sin contar `__tests__`).

### Configuración (`config.json`) y modelos `friday` / `jarvis`

El archivo de configuración se guarda en `~/.config/dots-acp/config.json` (o `%LOCALAPPDATA%\dots-acp\config.json` en Windows):

```json
{
  "names": { "dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S" },
  "ids": { "dot": "friday", "muse": "jarvis" },
  "transport": "mcp-events",
  "timeoutMs": 300000,
  "maxToolSteps": 25
}
```

- **`names`**: nombres visibles en el selector de modelos (por defecto `"Dot"` y `"Muse"`). También configurables con `DOTS_DOT_NAME` y `DOTS_MUSE_NAME`.
- **`ids`**: identificadores de modelo expuestos al cliente ACP (por defecto `"dot"` y `"muse"`). Útil si prefieres exponer `"friday"` y `"jarvis"` o mantener compatibilidad con hilos anteriores. En cualquier caso, los cuatro alias (`dot`, `muse`, `friday`, `jarvis`) se aceptan siempre al cambiar de modelo y en la herramienta `delegate`.
- **`transport`**: fija `"mcp-events"` para usar el transporte oficial en **Dot** (añádelo **solo tras** conectar `dots-acp serve` y confirmar `subscriptions >= 1`). `DOTS_TRANSPORT` tiene prioridad sobre `config.json`. **Muse** usa siempre navegador local.
- **`timeoutMs`**: tiempo máximo de espera por respuesta en ms (por defecto `300000`). `DOTS_TIMEOUT_MS` tiene prioridad.
- **`maxToolSteps`**: máximo de pasos de herramientas por turno (por defecto `25`, tope `200`). `DOTS_MAX_TOOL_STEPS` tiene prioridad.

### Variables de entorno `DOTS_*`

| Variable | Valor por defecto | Qué hace |
|---|---|---|
| `DOTS_ACP_FAKE` | `0` | `1` activa el modo de pruebas sin navegador (devuelve el prompt como eco). Solo pruebas. |
| `DOTS_ACP_FAKE_AGENT` | `0` | Con `DOTS_ACP_FAKE=1`, `1` activa respuestas guionizadas (`SCRIPT:[...]`) y el bucle de herramientas de texto. Solo pruebas. |
| `DOTS_ACP_FAKE_DELAY_MS` | `0` | Retraso extra en ms en cada paso del modo fake. Solo pruebas. |
| `DOTS_ACP_FAKE_SHARED` | `chatgpt,meta` | Backends cuyo chat falso comparten todas las sesiones en modo fake. |
| `DOTS_ALLOW_HTTP_CALLBACK` | — | Si está definida, permite URL de callback `http://` en el daemon MCP; sin ella solo `https://`. |
| `DOTS_BACKEND` | `chatgpt` | Asistente por defecto (`chatgpt` para Dot o `meta` para Muse). |
| `DOTS_CDP_PORT` | `9333` / `9334` | Puerto CDP local del navegador compartido (Dot / Muse). |
| `DOTS_CONFIG_DIR` | `~/.config/dots-acp` | Carpeta de configuración (`config.json`, `mcp-token`, `subscriptions.json`); por defecto `DOTS_DATA_DIR`. |
| `DOTS_CONTINUATION_MS` | `20000` | Tiempo en ms que se sigue esperando una continuación de la respuesta tras una pausa. |
| `DOTS_CONVERSATION_URL` | — | URL de una conversación concreta que se abre en lugar de buscar el Dot en la barra lateral. |
| `DOTS_DATA_DIR` | `~/.config/dots-acp` | Carpeta base de datos, perfiles y log (`%LOCALAPPDATA%\dots-acp` en Windows). |
| `DOTS_LOG_FORMAT` | texto | `json` escribe un objeto por línea con `timestamp`, `pid` y `message` en stderr y en el archivo de log |
| `DOTS_CDP_RETRIES` | `3` | Número máximo de reintentos tras perder la conexión CDP. |
| `DOTS_SHUTDOWN_TIMEOUT_MS` | `10000` | Tiempo máximo en milisegundos para terminar los turnos durante el apagado. |
| `DOTS_DEBUG` | `0` | `1` habilita logs detallados en `~/.config/dots-acp` |
| `DOTS_DELEGATE_MAX_ACTIVE` | `2` | Máximo de encargos `delegate` simultáneos por chat (hasta `8`). |
| `DOTS_DELEGATE_TIMEOUT_MS` | `1200000` | Tiempo máximo por encargo `delegate` (20 min). |
| `DOTS_DOT_NAME` | `Dot` | Nombre visible de Dot; sobrescribe `names.dot` de `config.json`. |
| `DOTS_HEADLESS` | `1` | Navegador oculto; `0` muestra la ventana de Chromium. |
| `DOTS_HOME_URL` | `https://chatgpt.com/dots/home` | No es una variable de entorno: constante interna con la URL de inicio de Dot. |
| `DOTS_IPC_PORT` | `8788` | Puerto local IPC del daemon MCP (`dots-acp serve`). |
| `DOTS_IPC_TOKEN` | — | Token IPC para el cliente MCP; sin él, el cliente no puede hablar con el daemon. |
| `DOTS_LOG_FILE` | `~/.config/dots-acp/dots-acp.log` | Ruta del log; `0` desactiva el log en disco. |
| `DOTS_MAX_TOOL_STEPS` | `25` | Máximo de pasos de herramientas por turno (hasta `200`). |
| `DOTS_MCP_HOST` | `127.0.0.1` | Host en el que escucha el daemon MCP. |
| `DOTS_MCP_PERMISSION_TIMEOUT_MS` | `90000` | Tiempo máximo en ms esperando la aprobación de un permiso MCP (90 s). |
| `DOTS_MCP_PORT` | `8787` | Puerto local MCP del daemon (`dots-acp serve`). |
| `DOTS_MCP_TOKEN` | — | Token MCP configurado en el entorno; si está definido no se puede rotar con `rotate-token`. |
| `DOTS_MCP_TOOLS` | auto | `1` exige daemon MCP para herramientas en Dot; `0` fuerza bloques tool. |
| `DOTS_MCP_TOOL_QUIET_MS` | `20000` | Silencio en ms tras una herramienta MCP antes de dar la respuesta por terminada. |
| `DOTS_MCP_TRUST_LOCAL_TUNNEL` | `0` | `1` confía en el túnel local del daemon MCP. |
| `DOTS_MUSE_NAME` | `Muse` | Nombre visible de Muse; sobrescribe `names.muse` de `config.json`. |
| `DOTS_MUSE_NEW_CHAT_URL` | — | URL opcional que abre un chat vacío en Muse si falla el selector del botón `+`. |
| `DOTS_NAME` | — | Nombre de tu Dot en la barra lateral si tienes varios. |
| `DOTS_NEW_CHAT_WAIT_MS` | `5000` | Tiempo máximo en ms esperando el botón de chat nuevo. |
| `DOTS_PROFILE_DIR` | — | Carpeta del perfil de Chromium; por defecto `profile` (Dot) o `meta-profile` (Muse) dentro de `DOTS_DATA_DIR`. |
| `DOTS_QUIET_MS` | `20000` | Silencio en ms sin cambios en la página antes de dar la respuesta por terminada. |
| `DOTS_SETTLE_MS` | `4000` | Tiempo en ms esperando que la página se estabilice antes de leer la respuesta. |
| `DOTS_STALL_RELOAD_MS` | `45000` | Tiempo en ms sin progreso tras el que se recarga la página para desbloquear una respuesta atascada. |
| `DOTS_TIMEOUT_MS` | `300000` | Tiempo máximo de espera por respuesta (5 min). |
| `DOTS_TOOL_OUTPUT_CHARS` | `12000` | Máximo de caracteres de salida de una herramienta (hasta `200000`). |
| `DOTS_TOOL_TIMEOUT_MS` | `120000` | Tiempo máximo por comando de herramienta (2 min, hasta `3600000`). |
| `DOTS_TOOLS` | `1` | `0` desactiva las herramientas del proyecto y `delegate`. |
| `DOTS_TRANSPORT` | navegador | `mcp-events` para usar MCP Events en Dot (prioridad sobre `config.json`). |
| `DOTS_TURN_TIMEOUT_MS` | `600000` | Tiempo máximo por turno en el daemon MCP (10 min). |
| `DOTS_URL` | `https://chatgpt.com/` / `https://muse.ai/` | URL base del asistente (Dot / Muse). |
| `DOTS_USER_AGENT` | — | User-Agent que usa Chromium en modo headless; por defecto el UA normal de un navegador visible. |

El log oculta los tokens MCP, IPC y de herramientas, las cabeceras `Authorization` y `Cookie`, y abrevia las rutas del usuario con `~`. Las URLs de conversaciones se reducen al host y a un prefijo del identificador. Por defecto solo se registra la longitud del prompt. Con `DOTS_DEBUG=1` el log muestra el prompt completo con la misma redacción.

Comandos de barra en el chat: `/goal <objetivo>`, `/goal` (estado) y `/goal clear` (cancelar).

---

## Transporte MCP Events, Cloudflare y `systemd`

Para usar tu Dot sin navegador (vía oficial de OpenAI MCP Events) y con herramientas nativas MCP:

1. Arranca el daemon local: `node bin/dots-acp.js serve` (escucha MCP en `127.0.0.1:8787` e IPC local en `127.0.0.1:8788`).
2. Expón **solo** el puerto `8787` por HTTPS con **Cloudflare Tunnel** (`cloudflared`, preferiblemente un Named Tunnel con subdominio fijo).
3. En Linux, déjalos corriendo en segundo plano con los servicios `systemd --user` (`dotmuse-mcp.service` y `dotmuse-tunnel.service`).
4. Conecta `https://<tu-host>/mcp/<token>` en ChatGPT (**Ajustes → Apps y conectores**), suscribe tu Dot a `t3.prompt`, comprueba `subscriptions >= 1` en `http://127.0.0.1:8788/status` y activa `"transport": "mcp-events"` en `config.json`.

> Guía completa con ficheros `systemd`, Quick/Named Tunnel de Cloudflare, verificación y uso multi-dispositivo: **[`docs/mcp-tunnel.md`](docs/mcp-tunnel.md)**.

---

## Trabajo en equipo (`delegate`)

F.R.I.D.A.Y y J.A.R.V.I.S pueden dividirse tareas o pedirse revisiones dentro del mismo chat con `delegate` y `delegate_status`:

- **`delegate {"assistant": "friday" | "jarvis", "task": "...", "wait"?: true}`**: lanza una subtarea en la misma carpeta del proyecto. Con `wait: false` devuelve un id (`d1`, `d2`…) para trabajar en paralelo y recoger el resultado después con **`delegate_status {"id", "wait": true}`**.
- Las herramientas y permisos del encargado se muestran en tu chat con su nombre delante (`J.A.R.V.I.S › run: pnpm test`).
- El turno del asistente que delega **no se cierra** mientras haya encargos pendientes: `dots-acp` espera, entrega los resultados al asistente y permite integrarlos y verificarlos en el mismo turno.
- Profundidad máxima `1`, hasta `2` encargos activos por chat, cancelación en cascada con **Stop**, y rechazo automático de autodelegación cuando la conversación es compartida (siempre en Dot; en Muse si no abrió chat nuevo).

> Documentación detallada de `delegate` (flujo, límites, permisos y uso por MCP): **[`docs/delegate.md`](docs/delegate.md)**.

---

## Solución de problemas

```bash
dots-acp doctor
```

Empieza siempre por ahí: `dots-acp doctor` comprueba Node.js, el ejecutable de Chromium, el acceso CDP de Dot y Muse, el IPC del daemon MCP, el archivo `mcp-token`, las suscripciones caducadas en disco y el tamaño del log.

El comando lee el estado local sin crear archivos, iniciar procesos ni limpiar suscripciones. Un navegador cerrado aparece como CDP inaccesible, incluso si Chromium está instalado. La presencia del almacén de cookies indica que el perfil se ha inicializado. Para confirmar que la sesión sigue vigente, abre el perfil con `dots-acp login` o `muse-acp login`. En Windows, el diagnóstico comprueba el archivo del token sin validar su ACL.

Usa `dots-acp doctor --json` para obtener un objeto con `ok` y `checks`. Cada comprobación tiene `id`, `status` (`OK` o `FALLO`), `detail` y, si falla, `advice`. El comando devuelve 0 si pasan todas las comprobaciones, 1 si alguna falla y 2 si recibe argumentos inválidos.

| Problema | Acción rápida |
|---|---|
| **Suscripción `t3.prompt` caducada** | Las suscripciones caducan a las 24h si el daemon o el túnel estuvieron caídos (`subscriptions: 0`). Comprueba ambos servicios, desconecta/vuelve a conectar el conector en ChatGPT (o pide al Dot que se resuscriba a `t3.prompt`) y confirma `subscriptions >= 1`. |
| **Túnel Cloudflare caído** | Revisa `systemctl --user status dotmuse-tunnel.service` y `journalctl --user -u dotmuse-tunnel.service`. Si usas Quick Tunnel (`trycloudflare.com`), la URL cambia al reiniciar y debes actualizarla en ChatGPT; usa un Named Tunnel para evitarlo. |
| **Muse sin chat nuevo (`no_button`)** | Si el log indica `no_button`, Muse cae a conversación compartida en serie. Define `DOTS_MUSE_NEW_CHAT_URL` o actualiza `metaSelectors.newChatButton` en [`src/selectors.ts`](src/selectors.ts). |
| **«Refresh tools» en ChatGPT** | Tras actualizar `dotmuse-acp` (p. ej. nuevas herramientas como `delegate`), compila, reinicia `dotmuse-mcp.service` y pulsa **Refresh tools** en **Ajustes → Apps y conectores → tu conector** en ChatGPT. |

> Guía completa de diagnósticos y comandos de verificación: **[`docs/troubleshooting.md`](docs/troubleshooting.md)**.

---

## Guías y documentación

- **MCP Events, túnel Cloudflare (`cloudflared`), `systemd` y varios dispositivos:** [`docs/mcp-tunnel.md`](docs/mcp-tunnel.md)
- **Trabajo en equipo (`delegate` y `delegate_status`):** [`docs/delegate.md`](docs/delegate.md)
- **Solución de problemas frecuentes:** [`docs/troubleshooting.md`](docs/troubleshooting.md)
- **Windows:** [`docs/windows.md`](docs/windows.md)
- **Hyprland / Omarchy** (ocultar ventanas si usas `DOTS_HEADLESS=0`): [`integrations/omarchy/README.md`](integrations/omarchy/README.md)
- **Selectores web** (si cambia ChatGPT o Muse): [`src/selectors.ts`](src/selectors.ts) · [`notes/selectors.md`](notes/selectors.md)
- **Tests:** ejecuta `pnpm test` (detalles en [`test/README.md`](test/README.md))
- **Historial de cambios:** [`CHANGELOG.md`](CHANGELOG.md)

## Desarrollo

Para desarrollar y ejecutar el linter (`pnpm run lint`), **ESLint 10** exige **Node.js `^20.19.0 || ^22.13.0 || >=24`** (declarado en `engines.node` de `package.json`; el runtime funciona a partir de Node 20+).

```bash
pnpm run build      # compila src/ con TypeScript 7 (tsc)
pnpm run typecheck  # comprobación estricta de tipos sin emitir (tsc --noEmit)
pnpm run lint       # ESLint 10 + typescript-eslint
pnpm test           # compila y ejecuta la suite completa (node --test)
pnpm run coverage   # compila y genera el informe de cobertura nativo de Node
```

- **TypeScript 7 + ESLint:** `package.json` usa el patrón *side-by-side* (`typescript` → `@typescript/typescript6` para la API JS que requiere `typescript-eslint`, y `typescript7` → `typescript@^7.0.2` para el binario `tsc`). CI verifica explícitamente que `pnpm exec tsc --version` siga siendo `7.x`.
- **Cobertura en CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) exige en verde `typecheck`, `lint` y `test`, y ejecuta `pnpm run coverage` como paso informativo (`continue-on-error: true`, sin umbrales de fallo) para mostrar el informe de cobertura en los logs de CI.

## Publicar una versión

Main está protegido: la versión y el CHANGELOG van en una rama con PR, y el tag se crea sobre main ya fusionado.

1. Crea una rama desde main (p. ej. `release-1.1.0`).
2. Sube la versión en `package.json` (campo `version`, p. ej. `1.1.0`).
3. Actualiza `CHANGELOG.md`: mueve los cambios de `[Unreleased]` a una sección `## [1.1.0] - YYYY-MM-DD` y deja un `[Unreleased]` vacío.
4. Abre un PR a main y fusiónalo tras la revisión.
5. Actualiza main en local y crea el tag sobre el commit fusionado:

```bash
git checkout main && git pull
git tag v1.1.0
git push origin v1.1.0
```

Al subir el tag, el workflow de release ejecuta los tests y crea la release de GitHub con las notas generadas a partir de los PR fusionados.

## Licencia

MIT. Proyecto no afiliado a OpenAI, Meta ni T3 Code.
