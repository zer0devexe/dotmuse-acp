# DotMuse ACP en Windows

## Instalar desde PowerShell

Instala Git, Node.js 20 o posterior y pnpm (`corepack enable` o `npm install -g pnpm`). Comprueba que `git`, `node` y `pnpm` están en el `PATH` de la terminal y de T3 Code. Si acabas de instalar Node.js, reinicia T3 Code para que herede el `PATH` actualizado.

```powershell
git clone https://github.com/zer0devexe/dotmuse-acp.git
Set-Location .\dotmuse-acp
pnpm install
pnpm build
```

El paso de instalación descarga Chromium a través de Playwright. Puedes ejecutar las pruebas con `pnpm test`.

## Iniciar sesión en los dos asistentes

Abre Chromium para **F.R.I.D.A.Y**, inicia sesión en ChatGPT y cierra la ventana cuando veas tus chats.

```powershell
Remove-Item Env:DOTS_BACKEND -ErrorAction SilentlyContinue
node .\bin\dots-acp.js login
```

Repite el proceso con **J.A.R.V.I.S** en muse.ai.

```powershell
$env:DOTS_BACKEND = "meta"
try {
    node .\bin\dots-acp.js login
} finally {
    Remove-Item Env:DOTS_BACKEND
}
```

También puedes abrir la sesión de J.A.R.V.I.S con `node .\bin\jarvis-acp.js login`. Los perfiles se guardan por separado en `%LOCALAPPDATA%\dots-acp\profile` y `%LOCALAPPDATA%\dots-acp\meta-profile`.

`DOTS_PROFILE_DIR` cambia el perfil del asistente predeterminado del proceso. `DOTS_CONFIG_DIR` cambia la carpeta de tokens y suscripciones de MCP. `DOTS_LOG_FILE` cambia la ruta del registro y el valor `0` lo desactiva.

## Configurar T3 Code

1. Abre **Settings → Providers** y añade un proveedor **ACP Registry**.
2. En **ACP source**, selecciona **Local command**.
3. En **Executable override**, introduce la ruta absoluta a `bin\dots-acp.cmd`. Desde la raíz del repositorio puedes copiarla con `(Resolve-Path .\bin\dots-acp.cmd).Path`. Un ejemplo es `C:\Users\Ana\dotmuse-acp\bin\dots-acp.cmd`.
4. Deja vacío **Authentication method**. Abre un chat con el proveedor y elige **F.R.I.D.A.Y** o **J.A.R.V.I.S** en el selector de modelos.

Usa la ruta a `bin\jarvis-acp.cmd` si quieres que ese proveedor abra J.A.R.V.I.S de forma predeterminada. Ambos lanzadores requieren que T3 Code pueda encontrar `node.exe` en su `PATH`.
