# Integración con Omarchy (Hyprland)

Esta carpeta contiene reglas endurecidas y scripts de instalación para ocultar y aislar visualmente las ventanas de Chromium que abre `dotmuse-acp` (clases `dots-acp` y `jarvis-acp`) en **Omarchy** (Hyprland con configuración en Lua) o en **Hyprland clásico**.

## Archivos

- [`rules.lua`](rules.lua): snippet recomendado para `~/.config/hypr/hyprland.lua` (Omarchy).
- [`rules.conf`](rules.conf): equivalente en sintaxis clásica de `hyprland.conf`.
- [`install.sh`](install.sh): añade el bloque de `rules.lua` a `~/.config/hypr/hyprland.lua` de forma idempotente (entre marcadores `-- BEGIN dotmuse-acp` y `-- END dotmuse-acp`), crea un backup con fecha antes de editar, y ejecuta `hyprctl reload` + `hyprctl configerrors`.
- [`uninstall.sh`](uninstall.sh): elimina únicamente el bloque entre marcadores, creando un backup con fecha antes de editar, y recarga Hyprland.

## Instalación rápida (Omarchy)

```bash
./integrations/omarchy/install.sh
```

Para desinstalar:

```bash
./integrations/omarchy/uninstall.sh
```

No requiere `sudo`. Si tu archivo está en otra ruta, puedes pasar `HYPR_CONFIG=/ruta/a/hyprland.lua`.

## Qué hacen las reglas

- **Coincidencia estricta por clase (`^dots-acp$`, `^jarvis-acp$`):** nunca se usa `title`, ya que el título de la ventana lo controla la página web cargada.
- **`workspace = "special:dots silent"`:** envía las ventanas al workspace especial `special:dots` sin cambiar tu workspace actual.
- **`no_initial_focus = true` y `focus_on_activate = false`:** evita que las ventanas roben el foco al abrirse o al solicitar activación.
- **`suppress_event = "activate activatefocus maximize fullscreen"`:** ignora peticiones de activación, foco, maximizado o pantalla completa emitidas por la ventana/página.
- **`no_screen_share = true`:** oculta las ventanas y sus popups con un rectángulo negro en compartición de pantalla y capturas de Wayland/Hyprland.

## Modelo de amenazas

### Qué protege esta integración

- **Exposición accidental en pantalla:** las sesiones autenticadas de `chatgpt.com` y `muse.ai` no aparecen en tus workspaces normales.
- **Fugas en videollamadas o grabaciones:** incluso si abres `special:dots` por error mientras compartes pantalla, `no_screen_share` impide que se muestre el contenido.
- **Robo de foco / inyección de teclado accidental:** evita que teclees contraseñas o comandos en la ventana del navegador si se abre o intenta activarse en segundo plano.
- **Suplantación por título:** al filtrar solo por `class` anclada (`^...$`), una web maliciosa no puede evadir ni activar la regla cambiando `document.title`.

### Qué NO protege esta integración

- **Puerto CDP local (`127.0.0.1:9333` / `9334`, `DOTS_CDP_PORT`):** cualquier proceso local ejecutado bajo tu mismo usuario puede conectarse al puerto de depuración de Chromium y controlar la sesión.
- **Perfiles en disco (`~/.config/dots-acp/profile`, `~/.config/dots-acp/meta-profile`):** las cookies y tokens de sesión viven en disco. Su protección depende de los permisos del sistema de archivos (recomendado `chmod 700 ~/.config/dots-acp`) y del cifrado de disco.
- **Logs (`~/.config/dots-acp/dots-acp.log`, `DOTS_LOG_FILE`):** pueden registrar metadatos o información de depuración. Puedes desactivarlos con `DOTS_LOG_FILE=0`.
- **Acceso manual al workspace especial:** si alternas el workspace `special:dots` manualmente (p. ej. `hyprctl dispatch togglespecialworkspace dots`), las ventanas serán visibles en tu monitor local.
- **Ventana de `login`:** `dots-acp login` abre Chromium sin la clase `dots-acp`/`jarvis-acp` para que puedas iniciar sesión a mano; esa ventana no queda oculta ni protegida por `no_screen_share`.

## Cómo verificar

1. Comprobar que Hyprland recargó sin errores:

```bash
hyprctl reload
hyprctl configerrors
```

`hyprctl configerrors` no debería devolver ninguna salida.

2. Con el agente activo, comprobar la clase y el workspace asignado a las ventanas:

```bash
hyprctl clients
```

Busca los bloques con `class: dots-acp` o `class: jarvis-acp` y verifica que muestran:
- `workspace: ... (special:dots)`

También puedes filtrarlo directamente con `jq`:

```bash
hyprctl clients -j | jq '.[] | select(.class == "dots-acp" or .class == "jarvis-acp") | {class, workspace: .workspace.name, initialTitle}'
```
