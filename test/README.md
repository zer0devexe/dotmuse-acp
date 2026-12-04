# Pruebas de conformidad ACP (`dots-acp`)

Esta carpeta contiene el smoke test de conformidad ACP sobre `stdio` (NDJSON JSON-RPC 2.0) usando `node:test`, sin dependencias externas adicionales.

## Cómo ejecutar

Primero compila el proyecto y luego ejecuta el runner nativo de Node:

```bash
npm run build
node --test test/*.test.mjs
```

## Qué verifican las pruebas

- **Binario compilado**: comprueba que `dist/index.js` existe y que `bin/dots-acp.js` es ejecutable (se lanza directamente como proceso hijo).
- **Guardia pre-`initialize`**: enviar `session/new` antes de `initialize` devuelve error JSON-RPC `-32600`.
- **Handshake `initialize`**: valida `protocolVersion: 1`, `agentCapabilities`, `agentInfo` y `authMethods`.
- **`session/new`**: devuelve un `sessionId` no vacío.
- **`session/prompt` + `session/update`**: verifica que las notificaciones `session/update` (`agent_message_chunk` con `content.type === "text"`) lleguen antes de la respuesta de `session/prompt`, que el texto concatenado coincida con el prompt enviado, que `stopReason === "end_turn"`, y que turnos sucesivos en la misma sesión no mezclen estado.
- **Sesión inexistente**: enviar `session/prompt` con un `sessionId` desconocido responde con un error JSON-RPC válido sin tumbar el proceso.
- **`session/cancel`**: verifica cancelación de un `session/prompt` en curso (`stopReason === "cancelled"`), que `session/cancel` (notificación) no produzca respuesta JSON-RPC, que cancelar en reposo sea un no-op seguro y que la sesión siga operativa después.
- **Pureza de `stdout`**: valida byte a byte que **nada salvo mensajes JSON-RPC 2.0 delimitados por `\n`** se escriba en `stdout` (sin logs, líneas vacías, texto plano ni bytes sobrantes al cerrar). Todos los logs deben ir exclusivamente a `stderr`.
- **Cierre limpio**: al cerrar `stdin` (EOF), el proceso termina con código `0`.

## Contrato que debe soportar la implementación (`DOTS_ACP_FAKE=1`)

Para ejecutar estas pruebas sin abrir Playwright/Chromium ni depender de una sesión real de `chatgpt.com`, la implementación debe soportar el modo fake activado por variable de entorno:

### 1. `DOTS_ACP_FAKE=1` (obligatorio)

Cuando `process.env.DOTS_ACP_FAKE === "1"`:

- **No lanzar navegador**: `openDot()` / el ciclo de `session/new` no debe iniciar Chromium ni comprobar login en `chatgpt.com`; debe resolver de forma inmediata con un stub o ruta fake.
- **Eco exacto del prompt**: en `session/prompt`, la implementación debe devolver el texto extraído del prompt **exactamente igual** (sin prefijos ni sufijos adicionales) emitiendo una o más notificaciones `session/update` con:
  ```json
  {
    "sessionId": "<sessionId>",
    "update": {
      "sessionUpdate": "agent_message_chunk",
      "content": { "type": "text", "text": "<chunk>" }
    }
  }
  ```
  de modo que la concatenación de todos los chunks emitidos durante el turno sea igual al texto del prompt, y resolver `session/prompt` con `{ "stopReason": "end_turn" }`.

### 2. `DOTS_ACP_FAKE_DELAY_MS` y `session/cancel` (obligatorio para probar cancelación en vuelo)

Cuando `DOTS_ACP_FAKE=1` y se define `DOTS_ACP_FAKE_DELAY_MS` (entero en milisegundos, por defecto `0`):

- El modo fake debe esperar (totalmente o entre chunks) esa duración de forma asíncrona **escuchando el `AbortSignal` de la sesión**.
- Si llega `session/cancel` mientras el turno está en vuelo, el `AbortSignal` debe abortar la espera de inmediato y `session/prompt` debe resolver con `{ "stopReason": "cancelled" }`.
- Si llega `session/cancel` cuando no hay ningún prompt activo, debe ser un no-op seguro y permitir que el siguiente `session/prompt` en esa sesión termine con `end_turn`.

### 3. Reglas generales de transporte `stdio`

- **`stdout` exclusivo para JSON-RPC 2.0**: ningún `console.log` ni salida de depuración puede tocar `stdout`. Todo diagnóstico debe ir a `stderr` (p. ej. `console.error`).
- **Cierre al recibir EOF en `stdin`**: al cerrarse la conexión ACP, el proceso debe liberar recursos (sin fallar en modo fake) y salir con código `0`.

## Asistente con guion (`DOTS_ACP_FAKE_AGENT=1`)

Para probar `delegate` y el bucle de herramientas por texto sin navegador, `test/delegate.test.mjs` activa además:

- **`DOTS_ACP_FAKE_AGENT=1`**: Jarvis usa el `agentLoop` real. El primer mensaje de una sesión puede llevar una línea `SCRIPT:[paso, …]` (JSON en una línea), y cada envío posterior de esa sesión responde con el siguiente paso: un texto (puede contener bloques ```` ```tool ````), `"$ECHO"` (devuelve el mensaje recibido) o `{"reply", "delay"?, "echo"?}`. Sin `SCRIPT:`, hace eco como siempre. Un encargo recibe su guion en el texto de `task`.
- **`DOTS_ACP_FAKE_SHARED`** (por defecto `chatgpt,meta`): backends cuya conversación falsa comparten todas las sesiones, como el Dot real, y cuyos turnos se serializan. Con `chatgpt`, Muse tiene una conversación por sesión, como en el navegador.
