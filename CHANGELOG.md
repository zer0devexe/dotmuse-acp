# Changelog

Todos los cambios relevantes de **dotmuse-acp** se documentan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [Versionado Semántico](https://semver.org/lang/es/).

## [Unreleased]

## [1.1.0] - 2026-12-09

### Añadido

- **Apagado limpio ante `SIGTERM`/`SIGINT`:** el agente ACP deja de aceptar prompts, da a los turnos en curso hasta `DOTS_SHUTDOWN_TIMEOUT_MS` (10 s por defecto) para terminar y después los cancela antes de cerrar la conexión y liberar el navegador y sus locks. El daemon MCP (`serve`) deja de aceptar conexiones, espera a los turnos pendientes con el mismo límite, cierra los restantes con un error explícito, guarda las suscripciones de forma atómica (escritura temporal + `rename`) y cierra las sesiones de herramientas. Una segunda señal fuerza la salida.
- **Reintentos con backoff ante caídas de CDP:** si la conexión CDP con Chromium se pierde en mitad de un turno, se intenta recuperar la conexión con backoff exponencial con jitter (hasta `DOTS_CDP_RETRIES`, 3 por defecto), solo mientras aún no se haya emitido texto de la respuesta para no duplicar salida. Ante una entrega incierta se detiene el turno.
- **Logs estructurados:** `DOTS_LOG_FORMAT=json` emite un objeto JSON por línea en stderr y en el archivo de log.

- **`dots-acp doctor [--json]`:** comprueba Node.js, Chromium y CDP, perfiles de Dot y Muse, IPC del daemon, permisos del token MCP, suscripciones caducadas y tamaño del log sin modificar el estado local.
- Prueba de humo ACP en CI con el SDK sobre stdio y un navegador simulado. Cubre el cambio entre F.R.I.D.A.Y y J.A.R.V.I.S, el streaming, los permisos de herramientas, la cancelación y el cierre.
- **`data.toolToken` en eventos `t3.prompt`:** el token de herramientas por turno se envía en el campo `data.toolToken` del payload del evento MCP en lugar de incrustarlo en el texto del prompt.
- **Mensaje de diagnóstico claro ante suscripción `t3.prompt` caducada:** el daemon descarta suscripciones caducadas (sin reactivarlas a ciegas) e indica cómo comprobar daemon/túnel y reconectar o resuscribir el conector MCP en ChatGPT.
- **Ayuda CLI (`--help` / `-h` / `help`):** `dots-acp --help` muestra los subcomandos (`login`, `serve`) y las variables de entorno principales sin quedarse bloqueado esperando JSON-RPC por `stdin`.
- **Documentación ampliada:**
  - Banner gráfico en `README.md` (`docs/banner.svg`).
  - Guía práctica de MCP Events, túnel HTTPS con `cloudflared`, servicios `systemd --user` y uso multi-dispositivo (`docs/mcp-tunnel.md`).
  - Guía dedicada para la herramienta `delegate` y `delegate_status` (`docs/delegate.md`).
  - Guía de solución de problemas frecuentes (`docs/troubleshooting.md`).
  - Historial de cambios (`CHANGELOG.md`).

### Cambiado

- CI ejecuta las pruebas con Node.js 22 y 24 en Ubuntu y macOS y audita las dependencias en un job independiente que falla ante vulnerabilidades altas o críticas.
- **Redacción de logs:** se ocultan credenciales, se abrevian las rutas del usuario y las URLs de chat se reducen al host y un prefijo del identificador. Por defecto solo se registra la longitud del prompt.

- **Navegador oculto (`headless`) por defecto (`DOTS_HEADLESS=1`):** Chromium se lanza en segundo plano con un `User-Agent` estándar (configurable con `DOTS_USER_AGENT`) para evitar bloqueos de Cloudflare sin robar foco ni ratón; pasa `DOTS_HEADLESS=0` si prefieres ventana visible.
- **Aviso en `dots-acp login` con navegador compartido oculto:** avisa al usuario si el perfil ya está abierto en modo headless/oculto para que cierre sesiones activas antes de iniciar sesión.
- **Mensajes al usuario mejorados:** descripción genérica de `/goal` (válida para Dot y Muse), confirmación de ruta de perfil al guardar sesión en `login` y sugerencia de `DOTS_CDP_PORT` ante conflictos de puerto CDP.

### Corregido

- **Streaming con respuestas reescritas:** el lector de navegador tolera que la web reescriba una respuesta ya empezada a emitir (p. ej. al hidratar enlaces o reconciliar IDs de mensaje) sin perder texto ni corromper bloques `tool`.
- **Selectores de Muse y localización en español:** soporte para etiquetas en español en compositor, botón de envío, indicador de carga y prefijo del sustituto accesible; exclusión de botones de audio/vídeo/grabación/pantalla/tarea en `stopButton`; y detección mejorada de rutas de hilo nuevo (`/thread/new`, `/threads/new`, `/chat/new`, `/chats/new`).
- **Endurecimiento de MCP, herramientas, sesiones y delegación:** validación más estricta de `toolToken` y argumentos, rechazo de ciclos de espera recíprocos entre conversaciones compartidas, conservación del `cwd` y asistente durante todo el turno, limpieza de bloqueos/procesos hijos al cerrar y prevención de sobrescritura de bloques `tool` o respuestas repetidas.

## [1.0.0] - 2026-12-04

Primera versión estable de **dotmuse-acp**.

### Añadido

- **Agente ACP unificado para Dot y Muse:** conecta tu Dot de ChatGPT (`chatgpt.com/dots`) y tu asistente de Meta Muse (`muse.ai`) desde un único agente ACP (`bin/dots-acp.js`, más `bin/muse-acp.js` con Muse por defecto) y selector de modelos con nombres e IDs configurables vía `config.json` (`names`, `ids`) y alias `friday`/`jarvis`.
- **Modo agente con herramientas y permisos:** `list_dir`, `read_file`, `search`, `write_file`, `edit_file`, `run` y `gh` (lista blanca de subcomandos de solo lectura), acotadas al directorio del proyecto, protección contra enlaces simbólicos y archivos sensibles (`.env`, claves, credenciales), límites de pasos/salida/tiempo y aprobación interactiva desde T3 Code.
- **Trabajo en equipo (`delegate` y `delegate_status`):** permite a un asistente encargar subtareas al otro (con `wait: true` o `wait: false`), retransmitiendo herramientas y permisos al chat principal con el nombre del encargado, manteniendo el turno abierto hasta recoger resultados, limitando profundidad (1) y concurrencia (2 por defecto) y rechazando autodelegación en conversaciones compartidas.
- **Transporte oficial MCP Events (`dots-acp serve` y `transport: "mcp-events"`):** servidor MCP con webhooks firmados `t3.prompt` (Standard Webhooks), herramienta `t3_reply`, herramientas nativas del proyecto por `toolToken` de un solo turno y relay de permisos por IPC local (`127.0.0.1:8788`).
- **Navegador compartido independiente sobre CDP:** un único Chromium por perfil compartido entre varios procesos `dots-acp`, con contador de clientes vivos y cierre automático al salir el último proceso.
- **Aislamiento de sesiones y serialización de turnos:** conversaciones separadas por sesión en Muse con persistencia en `conversations.json` y serialización de turnos completos entre procesos (`dotmuse-turn.lock`) con aviso de cambio de sesión/proyecto cuando la conversación es compartida (Dot).
- **Serialización DOM de bloques de código y resiliencia en navegador:** extracción literal por `textContent` para preservar bloques ```` ```tool ```` y Markdown anidado, reintento ante timeouts de respuesta, gestión de `/goal` y limpieza de envoltorios del cliente ACP (`<user_request>`, handoffs de contexto).
- **Soporte multiplataforma e integraciones:** lanzadores y guía de Windows (`bin/*.cmd`, `docs/windows.md`), reglas e instalador para Omarchy/Hyprland (`integrations/omarchy/`), almacenamiento privado (`0700`/`0600` o ACL con `icacls`) y suite completa de pruebas unitarias, de conformidad ACP y smoke test en vivo (`pnpm test`, `test/live/delegate-smoke.mjs`).

[Unreleased]: https://github.com/zer0devexe/dotmuse-acp/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/zer0devexe/dotmuse-acp/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/zer0devexe/dotmuse-acp/releases/tag/v1.0.0
