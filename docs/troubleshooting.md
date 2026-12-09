# Solución de problemas frecuentes

Guía práctica para diagnosticar y resolver los fallos más habituales en **dotmuse-acp** (tanto en modo **MCP Events** como en modo **navegador**).

---

## 1. Suscripción `t3.prompt` caducada

### Síntoma

Al escribir en T3 Code con `"transport": "mcp-events"` (o `DOTS_TRANSPORT=mcp-events`), aparece:

> `No hay ninguna suscripción activa a t3.prompt (puede haber caducado mientras el daemon o el túnel estaban caídos)…`

O al consultar el estado local:

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status
# {"subscriptions":0}
```

### Por qué ocurre

Las suscripciones a `t3.prompt` en ChatGPT tienen un TTL por defecto de **24 horas** (guardado en `~/.config/dots-acp/subscriptions.json`). Si el daemon o el túnel estuvieron apagados cuando ChatGPT intentó renovarla, la suscripción caduca y `dots-acp serve` la descarta (las suscripciones caducadas se mantienen inactivas hasta que ChatGPT vuelve a suscribirse).

### Cómo solucionarlo

1. Verifica que tanto el daemon como el túnel están en marcha:
   ```bash
   systemctl --user status dotmuse-mcp.service dotmuse-tunnel.service
   ```
2. Comprueba que el endpoint público responde desde fuera (ver sección siguiente).
3. En ChatGPT ve a **Ajustes → Apps y conectores**, abre el conector de `dots-acp` y pulsa **Disconnect** → **Connect** (o abre una conversación con tu Dot y envíale de nuevo el prompt de suscripción de [`docs/mcp-tunnel.md`](mcp-tunnel.md#activar-mcp-events-t3prompt-en-orden)).
4. Confirma que vuelve a haber al menos una suscripción activa:
   ```bash
   curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status
   # Debe devolver {"subscriptions":1} (o mayor)
   ```

---

## 2. Túnel Cloudflare (`cloudflared`) caído o URL cambiada

### Síntoma

- En T3 Code falla la entrega de `t3.prompt` o el tiempo de espera se agota esperando `t3_reply`.
- ChatGPT muestra el conector MCP como desconectado o devuelve error de red al invocar herramientas.

### Diagnóstico rápido

1. Comprueba el servicio del túnel y sus últimos logs:
   ```bash
   systemctl --user status dotmuse-tunnel.service
   journalctl --user -u dotmuse-tunnel.service -n 50 --no-pager
   ```
2. Comprueba que el daemon MCP local escucha en `127.0.0.1:8787` y responde en el IPC `127.0.0.1:8788`:
   ```bash
   systemctl --user status dotmuse-mcp.service
   curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status
   ```
3. Prueba el endpoint público del túnel con `events/list`:
   ```bash
   curl -sS -X POST "https://<tu-host>/mcp/$(cat ~/.config/dots-acp/mcp-token)" \
     -H 'Content-Type: application/json' \
     -d '{"jsonrpc":"2.0","id":1,"method":"events/list","params":{}}'
   ```
   Debe devolver JSON-RPC con el evento `"t3.prompt"`.

### Causas y solución

- **Usas Quick Tunnel (`*.trycloudflare.com`) y se reinició el equipo o `cloudflared`:** cada reinicio genera un subdominio aleatorio nuevo. Obtén la URL activa:
  ```bash
  echo "$(journalctl --user -u dotmuse-tunnel.service -n 200 --no-pager | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n1)/mcp/$(cat ~/.config/dots-acp/mcp-token)"
  ```
  Actualiza la URL en ChatGPT (**Ajustes → Apps y conectores**), reconecta y vuelve a suscribir al Dot. Para evitarlo definitivamente, migra a un **Named Tunnel** con dominio fijo (ver [`docs/mcp-tunnel.md`](mcp-tunnel.md#opción-b--named-tunnel-recomendado-para-uso-diario-y-varios-dispositivos)).
- **Usas Named Tunnel y el servicio falló:** revisa el token (`--token <TUNNEL_TOKEN>`), conectividad a internet y que en Cloudflare Zero Trust el Public Hostname apunte exactamente a `http://127.0.0.1:8787`. Reinicia el servicio si hace falta:
  ```bash
  systemctl --user restart dotmuse-tunnel.service
  ```
- **Dos equipos usando el mismo Named Tunnel:** nunca ejecutes el mismo túnel/hostname en dos máquinas simultáneamente; cada equipo necesita su propio túnel y conector en ChatGPT.

---

## 3. Muse sin chat nuevo (`no_button` / conversación compartida)

### Síntoma

- Dos chats distintos con **Muse** (`jarvis`) acaban escribiendo en la misma conversación de `muse.ai` y esperan uno al otro en serie.
- En el log (`~/.config/dots-acp/dots-acp.log`) aparece:
  ```text
  no pude iniciar un chat nuevo … (no_button)
  ```
- Si J.A.R.V.I.S intenta autodelegarse una subtarea, `dots-acp` la rechaza indicando que la conversación es compartida.

### Por qué ocurre

`muse.ai` cambia con frecuencia la estructura de su barra lateral y los atributos `aria-label`/`data-testid` del botón `+` de nuevo chat. Cuando ninguno de los selectores de `metaSelectors.newChatButton` en [`src/selectors.ts`](../src/selectors.ts) coincide con la interfaz actual, `dots-acp` cae de forma segura a la conversación compartida con serialización de turnos completos (evitando mezclar respuestas).

### Cómo solucionarlo

1. **Atajo rápido por URL (`DOTS_MUSE_NEW_CHAT_URL`):** si conoces una URL de `muse.ai` que abre siempre un chat vacío (por ejemplo `https://muse.ai/`), configúrala en el entorno del proceso ACP:
   ```bash
   DOTS_MUSE_NEW_CHAT_URL="https://muse.ai/"
   ```
   `dots-acp` solo acepta la URL si comprueba que la página arranca sin mensajes previos tras unos segundos.
2. **Inspeccionar y actualizar el selector:**
   - Lanza temporalmente con ventana visible (`DOTS_HEADLESS=0`) o abre `muse.ai` con el perfil de Muse (`~/.config/dots-acp/meta-profile`).
   - Inspecciona en DevTools el botón `+` / «Nuevo chat» (o el botón que abre la barra lateral) y anota su `aria-label`, `data-testid` o enlace.
   - Añade el selector al principio de `metaSelectors.newChatButton` (o `sidebarToggle` / `newChatMenuItem`) en [`src/selectors.ts`](../src/selectors.ts), recompila con `pnpm build` y prueba. Hay notas detalladas en [`notes/selectors.md`](../notes/selectors.md#conversación-por-sesión-dot-vs-muse).

---

## 4. «Refresh tools» en ChatGPT (herramientas faltantes o desactualizadas)

### Síntoma

Tras actualizar `dotmuse-acp` (por ejemplo, al incorporar `delegate`/`delegate_status` o cambios en el esquema de herramientas o `t3.prompt`):
- El Dot afirma que no tiene disponible la herramienta `delegate` (o alguna herramienta nueva).
- El Dot llama a una herramienta con argumentos obsoletos o recibe errores de esquema (`Argumentos no válidos… Consulta su esquema en tools/list`).

### Por qué ocurre

ChatGPT cachea la lista de herramientas (`tools/list`) y eventos (`events/list`) del servidor MCP cuando conectas el conector. Actualizar el código local y reiniciar `dots-acp serve` **no** obliga automáticamente a ChatGPT a volver a leer el catálogo.

### Cómo solucionarlo

1. Compila la nueva versión y reinicia el daemon MCP para que sirva los esquemas actualizados:
   ```bash
   pnpm build
   systemctl --user restart dotmuse-mcp.service
   ```
2. Comprueba que el daemon ya publica las herramientas actuales (incluidas `t3_reply`, herramientas del proyecto y `delegate` / `delegate_status`):
   ```bash
   curl -sS -X POST "https://<tu-host>/mcp/$(cat ~/.config/dots-acp/mcp-token)" \
     -H 'Content-Type: application/json' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
   ```
3. En ChatGPT ve a **Ajustes → Apps y conectores**, abre el conector de `dots-acp` y pulsa **Refresh tools** (o **Actualizar herramientas**).
4. Si tras refrescar el Dot sigue sin ver los cambios, pulsa **Disconnect** y vuelve a pulsar **Connect** en el conector (recuerda verificar después `subscriptions >= 1` en `GET /status` si usas `mcp-events`).

---

## 5. Sesión cerrada, Cloudflare Challenge o `login` invisible

- **La ventana de `dots-acp login` no aparece:** el log mostrará:
  > `Aviso: el navegador compartido ya estaba abierto en modo oculto/headless.`
  Cierra los chats activos de T3 Code que estén usando `dots-acp` (o espera a que se cierre el Chromium compartido) y vuelve a ejecutar `node bin/dots-acp.js login` (o `DOTS_BACKEND=meta node bin/dots-acp.js login` para Muse).
- **Sesión caducada o desafío de Cloudflare en modo navegador:** vuelve a ejecutar `login` para el asistente afectado. Si Cloudflare bloquea el modo headless en tu red, prueba temporalmente con `DOTS_HEADLESS=0` (y oculta la ventana con las reglas de [`integrations/omarchy/README.md`](../integrations/omarchy/README.md) si usas Hyprland/Omarchy) o cambia Dot al transporte oficial `mcp-events`.

---

## 6. Errores de puertos, permisos o `HTTP 401`

| Error / Síntoma | Causa | Solución |
|---|---|---|
| `HTTP 401` en `/mcp/<token>` o `/status` | El token usado no coincide con `~/.config/dots-acp/mcp-token` o `ipc-token` (o `DOTS_MCP_TOKEN` / `DOTS_IPC_TOKEN`). | Compara la URL del conector en ChatGPT con `cat ~/.config/dots-acp/mcp-token`. Comprueba también que el agente ACP y `dots-acp serve` comparten el mismo `DOTS_CONFIG_DIR` / `DOTS_IPC_TOKEN`. |
| `El puerto 9333/9334 ya está en uso` | Otro proceso escucha en el puerto CDP local de Dot (`9333`) o Muse (`9334`). | Cierra el proceso que ocupa ese puerto o define `DOTS_CDP_PORT` con otro puerto libre. |
| `No se puede contactar con el daemon` | `DOTS_TRANSPORT=mcp-events` o `DOTS_MCP_TOOLS=1` activo sin `dots-acp serve` en marcha. | Arranca `dots-acp serve` (o `systemctl --user start dotmuse-mcp.service`) y revisa `DOTS_IPC_PORT` (por defecto `8788`). |
| `toolToken no válido o caducado` | El Dot reutilizó un `toolToken` de un turno anterior o la sesión ACP ya terminó/se canceló. | Vuelve a enviar el mensaje en un turno nuevo; asegúrate de usar la versión actual del daemon y de haber hecho **Refresh tools** si actualizaste recientemente. |

---

## 7. Cómo recoger logs para depurar

Por defecto, `dots-acp` registra eventos en `~/.config/dots-acp/dots-acp.log` (en Windows `%LOCALAPPDATA%\dots-acp\dots-acp.log`) **sin incluir el contenido de tus prompts**. Al alcanzar 5 MiB, el registro rota y conserva una copia anterior con el sufijo `.1`. Las entradas individuales que exceden el límite se recortan en el archivo.

Para obtener traza completa al investigar un fallo:

```bash
DOTS_DEBUG=1 node bin/dots-acp.js
```

Con `DOTS_DEBUG=1`:
- El log incluye detalles de mensajes y parámetros JSON-RPC (útil para depurar handshakes y herramientas).
- El último prompt recibido del cliente se guarda en `~/.config/dots-acp/last-prompt.txt` (permisos `0600`).

> [!WARNING]
> Desactiva `DOTS_DEBUG=1` cuando termines de depurar y revisa el log antes de compartirlo, ya que en este modo puede contener el texto completo de tus conversaciones. El archivo `last-prompt.txt` contiene el prompt original.
