[![CI](https://github.com/zer0devexe/dotmuse-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/zer0devexe/dotmuse-acp/actions/workflows/ci.yml)

![dotmuse-acp — Conector ACP y MCP para Dot y Muse](docs/banner.svg)

# dotmuse-acp

Usa tus asistentes de **ChatGPT Dot** (`chatgpt.com/dots`) y **Muse** (`muse.ai`, Meta) dentro de [T3 Code](https://t3.codes) o cualquier cliente [ACP](https://agentclientprotocol.com) desde un único agente y selector de modelos.

*English: one ACP agent bringing your ChatGPT Dot and Meta Muse into T3 Code or any ACP client, via headless Playwright or OpenAI's official MCP Events (Dot).*

> ⚠️ **No oficial.** El modo navegador automatiza tus sesiones web locales bajo tu responsabilidad. El modo **MCP Events** (solo Dot) usa únicamente la vía oficial.

## Qué ofrece

- **Dos asistentes en un proveedor:** cambia entre **Dot** y **Muse** en el mismo chat y ponles el nombre que quieras.
- **Modo agente con permisos:** lectura (`list_dir`, `read_file`, `search`, `gh` solo lectura) y escritura/comandos (`write_file`, `edit_file`, `run`, `gh`) acotados al proyecto y aprobados desde T3 Code.
- **Trabajo en equipo (`delegate`):** un asistente puede encargar subtareas al otro y recoger resultados en el mismo turno.
- **MCP Events oficial (Dot):** `dots-acp serve` envía eventos firmados `t3.prompt` (con `data.toolToken` separado) y recibe respuestas por `t3_reply`, sin navegador.
- **Privado y discreto:** perfiles, logs (sin prompts por defecto) y tokens viven en `~/.config/dots-acp` (`0700`/`0600`) con navegador headless por defecto (`DOTS_HEADLESS=1`).

## Inicio rápido

Requiere **Node.js 20+** y **[pnpm](https://pnpm.io)**.

### 1. Instalar

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
pnpm install
pnpm build
```

### 2. Iniciar sesión (una vez por asistente)

```bash
node bin/dots-acp.js login                     # Dot (chatgpt.com)
DOTS_BACKEND=meta node bin/dots-acp.js login   # Muse (muse.ai)
```

Inicia sesión en el Chromium que se abre y cierra la ventana al ver tus chats.

### 3. Añadir a T3 Code

En **Settings → Providers → ACP Registry**:

- **ACP source:** `Local command`
- **Executable override:** ruta absoluta a `bin/dots-acp.js` (o `bin/dots-acp.cmd` en Windows)
- **Authentication method:** vacío

*(Usa `bin/muse-acp.js` si prefieres Muse como asistente predeterminado o en un proveedor aparte.)*

## Configuración básica

En `~/.config/dots-acp/config.json` (o `%LOCALAPPDATA%\dots-acp\config.json` en Windows):

```json
{
  "names": { "dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S" },
  "transport": "mcp-events"
}
```

Añade `"transport": "mcp-events"` solo tras conectar `dots-acp serve` y confirmar `subscriptions >= 1` (ver guía MCP). **Muse** usa siempre navegador local.

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_BACKEND` | `chatgpt` | Asistente por defecto (`chatgpt` o `meta`) |
| `DOTS_TRANSPORT` | navegador | `mcp-events` para usar MCP Events en Dot (tiene prioridad sobre `config.json`) |
| `DOTS_HEADLESS` | `1` | `0` para mostrar ventana visible de Chromium |
| `DOTS_TOOLS` | `1` | `0` para desactivar herramientas del proyecto |
| `DOTS_MCP_TOOLS` | auto | `1` exige daemon MCP para herramientas en Dot; `0` usa bloques de texto |
| `DOTS_DEBUG` | `0` | `1` habilita logs detallados para depuración |

Comandos útiles en el chat: `/goal <objetivo>`, `/goal`, `/goal clear`.

## Guías y documentación

- **MCP Events, túnel HTTPS (`cloudflared`), `systemd` y varios dispositivos:** [`docs/mcp-tunnel.md`](docs/mcp-tunnel.md)
- **Windows:** [`docs/windows.md`](docs/windows.md)
- **Hyprland / Omarchy** (ocultar ventanas si usas `DOTS_HEADLESS=0`): [`integrations/omarchy/README.md`](integrations/omarchy/README.md)
- **Selectores web** (si cambia ChatGPT o Muse): [`src/selectors.ts`](src/selectors.ts) · [`notes/selectors.md`](notes/selectors.md)
- **Tests:** ejecuta `pnpm test` (detalles en [`test/README.md`](test/README.md))

## Licencia

MIT. Proyecto no afiliado a OpenAI, Meta ni T3 Code.
