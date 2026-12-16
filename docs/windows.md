# DotMuse ACP en Windows

## Instalar desde PowerShell

Instala Git, Node.js 22.13 o posterior y pnpm (`corepack enable` o `npm install -g pnpm`). Comprueba que `git`, `node` y `pnpm` están en el `PATH` de la terminal y de T3 Code. Si acabas de instalar Node.js, reinicia T3 Code para que herede el `PATH` actualizado.

```powershell
git clone https://github.com/zer0devexe/dotmuse-acp.git
Set-Location .\dotmuse-acp
pnpm install
pnpm build
```

El paso de instalación descarga Chromium a través de Playwright. Puedes ejecutar las pruebas con `pnpm test`.

## Iniciar sesión en los dos asistentes

Abre Chromium para tu **Dot**, inicia sesión en ChatGPT y cierra la pestaña o la ventana cuando veas tus chats.

```powershell
Remove-Item Env:DOTS_BACKEND -ErrorAction SilentlyContinue
node .\bin\dots-acp.js login
```

Repite el proceso con **Muse** en `muse.ai`:

```powershell
$env:DOTS_BACKEND = "meta"
try {
    node .\bin\dots-acp.js login
} finally {
    Remove-Item Env:DOTS_BACKEND
}
```

También puedes abrir la sesión de Muse con `node .\bin\muse-acp.js login`. Los perfiles se guardan por separado en `%LOCALAPPDATA%\dots-acp\profile` y `%LOCALAPPDATA%\dots-acp\meta-profile` (con ACL restringida al usuario actual).

> [!NOTE]
> En uso normal, Chromium se lanza oculto en segundo plano (`DOTS_HEADLESS=1` por defecto). Si al ejecutar `login` ya había un chat de T3 Code abierto usando el navegador compartido en modo oculto, cierra esos chats primero y vuelve a ejecutar `login`.

## Configurar `config.json` y rutas

El archivo de configuración vive en `%LOCALAPPDATA%\dots-acp\config.json`. Por ejemplo, para personalizar los nombres en el selector de modelos (y activar `mcp-events` en Dot una vez conectado el daemon):

```json
{
  "names": { "dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S" },
  "ids": { "dot": "friday", "muse": "jarvis" },
  "transport": "mcp-events"
}
```

Variables de rutas útiles en Windows:
- `DOTS_DATA_DIR`: carpeta base de datos, perfiles y `config.json` (por defecto `%LOCALAPPDATA%\dots-acp`).
- `DOTS_PROFILE_DIR`: cambia el perfil del asistente predeterminado del proceso.
- `DOTS_CONFIG_DIR`: cambia la carpeta de tokens (`mcp-token`, `ipc-token`) y `subscriptions.json` de MCP.
- `DOTS_LOG_FILE`: cambia la ruta del registro (`0` lo desactiva).

## Configurar T3 Code

1. Abre **Settings → Providers** y añade un proveedor **ACP Registry**.
2. En **ACP source**, selecciona **Local command**.
3. En **Executable override**, introduce la ruta absoluta a `bin\dots-acp.cmd`. Desde la raíz del repositorio puedes copiarla con `(Resolve-Path .\bin\dots-acp.cmd).Path`. Un ejemplo es `C:\Users\Ana\dotmuse-acp\bin\dots-acp.cmd`.
4. Deja vacío **Authentication method**. Abre un chat con el proveedor y elige **Dot** o **Muse** (o los nombres de `config.json`) en el selector de modelos.

Usa la ruta a `bin\muse-acp.cmd` si quieres que ese proveedor abra Muse de forma predeterminada. Ambos lanzadores requieren que T3 Code pueda encontrar `node.exe` en su `PATH`.

Para usar **MCP Events** con `dots-acp serve` y `cloudflared` en Windows, sigue el mismo flujo de [`docs/mcp-tunnel.md`](mcp-tunnel.md) ejecutando `node .\bin\dots-acp.js serve` y `cloudflared.exe`. Si encuentras algún problema, consulta [`docs/troubleshooting.md`](troubleshooting.md).
