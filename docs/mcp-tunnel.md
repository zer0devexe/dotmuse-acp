# Guía práctica: MCP Events, túnel Cloudflare, `systemd` y varios dispositivos

Guía paso a paso para ejecutar `dots-acp serve`, exponerlo por HTTPS con Cloudflare Tunnel (`cloudflared`), dejarlo como servicio en segundo plano con `systemd --user` y usar tu Dot de ChatGPT en T3 Code desde uno o varios equipos.

```text
T3 Code ──ACP──▶ dots-acp (transport: mcp-events) ──IPC 127.0.0.1:8788──▶ dots-acp serve
                                                                              │  ▲
                                       webhook t3.prompt + data.toolToken ────┘  │ tools/call (t3_reply,
                                                   (HTTPS vía cloudflared)       │ herramientas proyecto, delegate)
                                                                                 ▼
                                                                     ChatGPT / tu Dot
```

---

## 1. Instalación y daemon MCP (`dots-acp serve`)

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
pnpm install
pnpm build
node bin/dots-acp.js serve
```

Al arrancar, el daemon escucha solo en loopback y crea dos tokens privados (`0600`) en `~/.config/dots-acp/` (o `DOTS_CONFIG_DIR`):

- **MCP (`127.0.0.1:8787`):** endpoint `/mcp/<token>` (o `/mcp` con cabecera `Authorization: Bearer <token>`), autenticado con `mcp-token` (mínimo 24 caracteres).
- **IPC local (`127.0.0.1:8788`):** solo para procesos locales de T3 Code (`dots-acp`), autenticado con `ipc-token` (mínimo 24 caracteres).

Variables opcionales del daemon:

| Variable | Por defecto | Uso |
|---|---|---|
| `DOTS_MCP_HOST` | `127.0.0.1` | Dirección de escucha del servidor MCP |
| `DOTS_MCP_PORT` | `8787` | Puerto del servidor MCP |
| `DOTS_IPC_PORT` | `8788` | Puerto del IPC local (solo `127.0.0.1`) |
| `DOTS_MCP_TRUST_LOCAL_TUNNEL` | desactivado | Con `1`, usa `CF-Connecting-IP` de conexiones desde loopback |
| `DOTS_MCP_TOKEN` | archivo `mcp-token` | Sobrescribe el token público MCP (≥ 24 caracteres) |
| `DOTS_IPC_TOKEN` | archivo `ipc-token` | Sobrescribe el token IPC local (≥ 24 caracteres) |
| `DOTS_CONFIG_DIR` | `~/.config/dots-acp` | Carpeta donde se guardan `mcp-token`, `ipc-token` y `subscriptions.json` |
| `DOTS_MCP_PERMISSION_TIMEOUT_MS` | `90000` | Tiempo máximo esperando aprobación de permiso en T3 Code |
| `DOTS_TURN_TIMEOUT_MS` | `600000` | Tiempo máximo de inactividad de un turno en el daemon |

> [!IMPORTANT]
> Expón por túnel **únicamente** el puerto `8787`. Mantén el `8788` siempre en `127.0.0.1` y trata `https://<tu-host>/mcp/<token>` como una credencial privada.

---

## 2. Túnel HTTPS con Cloudflare (`cloudflared`)

El daemon MCP admite hasta 16 KiB y 100 campos de cabecera, y hasta 1 MiB de cuerpo por petición. Aplica un plazo de lectura de 10 segundos a las cabeceras y otro de 10 segundos al cuerpo. El daemon admite 30 peticiones por minuto y por IP sin token o con un token inválido. Al superar esa cuota, devuelve `429` con `Retry-After`. Las peticiones con token válido quedan exentas de la cuota por IP y siguen sujetas a los límites de cabeceras y cuerpo.

Si `cloudflared` se ejecuta en el mismo equipo, mantén el origen MCP en loopback y configura `DOTS_MCP_TRUST_LOCAL_TUNNEL=1` en el entorno de `dots-acp serve` para aplicar la cuota a cada IP pública. Habilítalo cuando solo proxies de confianza puedan reenviar tráfico a ese puerto desde loopback. El daemon usa la IP de la conexión para peticiones de otros orígenes y para cabeceras `CF-Connecting-IP` ausentes o inválidas. Con la opción desactivada, todo el tráfico sin autenticar de un túnel local comparte la cuota de su IP de loopback.

### Opción A — Quick Tunnel (rápido o pruebas)

```bash
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787
```

Genera una URL temporal `https://<aleatorio>.trycloudflare.com` al instante. **Cambia cada vez que reinicias `cloudflared`**, por lo que tendrás que actualizar el conector en ChatGPT tras cada reinicio.

### Opción B — Named Tunnel (recomendado para uso diario y varios dispositivos)

1. Crea un túnel en Cloudflare Zero Trust con un subdominio fijo por equipo (p. ej. `dotmuse-pc.tudominio.com`) apuntando al servicio `http://127.0.0.1:8787`.
2. Arranca el túnel con su token:

```bash
cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>
```

---

## 3. Servicios en segundo plano en Linux (`systemd --user`)

Crea `~/.config/systemd/user/dotmuse-mcp.service`:

```ini
[Unit]
Description=DotMuse MCP & IPC Daemon (dots-acp serve)

[Service]
ExecStart=/usr/bin/node /ruta/a/dotmuse-acp/bin/dots-acp.js serve
WorkingDirectory=/ruta/a/dotmuse-acp
Environment=DOTS_MCP_HOST=127.0.0.1
Environment=DOTS_MCP_PORT=8787
Environment=DOTS_IPC_PORT=8788
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Crea `~/.config/systemd/user/dotmuse-tunnel.service`:

- Con **Named Tunnel** (recomendado), usa `ExecStart=/ruta/a/cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>` (o guarda el token en un `EnvironmentFile` con permisos `0600`).
- Con **Quick Tunnel**, usa `ExecStart=/ruta/a/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787`.

```ini
[Unit]
Description=Cloudflare Tunnel for DotMuse MCP (127.0.0.1:8787)
After=network-online.target dotmuse-mcp.service
Wants=dotmuse-mcp.service

[Service]
ExecStart=/ruta/a/cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Recarga `systemd`, habilita y arranca ambos servicios:

```bash
systemctl --user daemon-reload
systemctl --user enable --now dotmuse-mcp.service dotmuse-tunnel.service
```

Para ver la URL activa del túnel (Named Tunnel vía `DOTS_TUNNEL_URL` o `~/.cloudflared/*.yml`, o Quick Tunnel vía las métricas de cloudflared) y los pasos para configurar el conector, ejecuta:

```bash
dots-acp tunnel-url
```

No imprime el token. 
Comandos útiles de operación y diagnóstico:

```bash
# Ver estado de ambos servicios
systemctl --user status dotmuse-mcp.service dotmuse-tunnel.service

# Ver logs recientes
journalctl --user -u dotmuse-mcp.service -n 50 --no-pager
journalctl --user -u dotmuse-tunnel.service -n 50 --no-pager

# Reiniciar tras compilar una nueva versión (pnpm build)
systemctl --user restart dotmuse-mcp.service

# Opcional: mantener los servicios activos incluso sin sesión gráfica abierta
loginctl enable-linger "$USER"
```

Si usas Quick Tunnel, puedes consultar la URL completa activa con:

```bash
echo "$(journalctl --user -u dotmuse-tunnel.service -n 200 --no-pager | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n1)/mcp/$(cat ~/.config/dots-acp/mcp-token)"
```

---

## 4. Conectar en ChatGPT y elegir modo

1. En ChatGPT ve a **Ajustes → Apps y conectores** y añade un servidor MCP con la URL `https://<tu-host>/mcp/<token>`.
2. Pulsa **Connect** y asegúrate de habilitar el conector para tu Dot.

| Modo | Cómo funciona | Cuándo usarlo |
|---|---|---|
| **Navegador + herramientas MCP** (por defecto) | Envía prompts por Playwright y, si detecta `dots-acp serve` en IPC, ejecuta las herramientas del proyecto y `delegate` por MCP (con fallback automático a bloques ```` ```tool ````). | No requiere suscripción a eventos `t3.prompt`. |
| **MCP Events (`t3.prompt`)** | Vía oficial sin navegador para el Dot: webhooks firmados `t3.prompt` (con `data.toolToken` separado por turno) + respuestas por `t3_reply` + herramientas nativas MCP. | Cuando quieras usar Dot completamente sin automatización de navegador. |

### Rotar el token del conector

Ejecuta el comando con el origen HTTPS actual del túnel, sea fijo o temporal:

```bash
dots-acp rotate-token https://dotmuse-pc.tudominio.com
```

Si ejecutas la CLI desde el repositorio, usa `node bin/dots-acp.js rotate-token` con el mismo origen. Usa el mismo `DOTS_CONFIG_DIR` que el daemon. Si el servicio usa `DOTS_MCP_TOKEN`, quita esa variable de su configuración y del entorno de la CLI para pasar a usar el archivo.

El comando reemplaza `mcp-token` de forma atómica con permisos `0600` e imprime la URL nueva. Guárdala como credencial privada. Reinicia el daemon MCP cuando quieras activar el token nuevo e invalidar el anterior. A continuación, actualiza la URL en **Ajustes → Apps y conectores** de ChatGPT y reconecta el conector.

### Activar MCP Events (`t3.prompt`) en orden

1. Envía una sola vez este mensaje a tu Dot en ChatGPT:
   > Suscríbete al evento `t3.prompt` del conector MCP `<nombre-del-conector>`. Cuando recibas un evento `t3.prompt`, trata su campo `text` como un mensaje mío desde T3 Code y respóndelo llamando a `t3_reply` con el mismo `sessionId` y `turnId` (`done:true` en la última llamada). Si el evento trae `data.toolToken`, pásalo como `toolToken` a las herramientas del proyecto de este turno. Responde siempre por `t3_reply`, no en el chat.
2. Verifica que el daemon ya tiene la suscripción activa **antes** de cambiar el transporte:
   ```bash
   curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status
   ```
   Debe devolver `{"subscriptions":1}` (o mayor que `0`).
3. Solo cuando `subscriptions >= 1`, añade `"transport": "mcp-events"` en `~/.config/dots-acp/config.json`:
   ```json
   {
     "names": { "dot": "F.R.I.D.A.Y", "muse": "J.A.R.V.I.S" },
     "transport": "mcp-events"
   }
   ```
   *(La variable `DOTS_TRANSPORT=mcp-events` tiene prioridad sobre `config.json`. **Muse** sigue usando navegador siempre.)*

### Tras actualizar `dotmuse-acp`: «Refresh tools»

Siempre que actualices el repositorio y añadas o cambies herramientas MCP (como `delegate` / `delegate_status`):

1. Compila y reinicia el daemon (`pnpm build && systemctl --user restart dotmuse-mcp.service`).
2. En ChatGPT ve a **Ajustes → Apps y conectores → tu conector** y pulsa **Refresh tools** (o desconecta y vuelve a conectar si el catálogo no se actualiza).

---

## 5. Varios dispositivos (PC, portátil, etc.)

- **Regla de oro:** usa **1 conector en ChatGPT + 1 túnel/subdominio + 1 `mcp-token` independiente por dispositivo**. Por ejemplo:
  - `dots-acp (pc)` → `https://dotmuse-pc.tudominio.com/mcp/<token-pc>`
  - `dots-acp (portatil)` → `https://dotmuse-portatil.tudominio.com/mcp/<token-portatil>`
- **Qué NO hacer:** nunca ejecutes el mismo Named Tunnel ni el mismo hostname en dos equipos a la vez; `toolToken`, el IPC, las sesiones y `subscriptions.json` son locales a cada máquina.
- **Prompt multi-dispositivo para tu Dot:**
  > Cuando recibas un evento `t3.prompt`, responde llamando a `t3_reply` y usa las herramientas del proyecto (`list_dir`, `read_file`, `search`, `write_file`, `edit_file`, `run`, `gh`, `delegate`, `delegate_status`) **del mismo conector MCP que emitió el evento `t3.prompt`**, pasando `data.toolToken` como `toolToken`, sin mezclar conectores ni responder en el chat.
- **Convivencia y límites:**
  - Un dispositivo apagado no afecta a los que están encendidos.
  - Un Dot tiene una sola conversación continua y el bloqueo de turno es local por máquina: evita lanzar dos turnos simultáneos al mismo segundo desde dos dispositivos distintos.
  - **Muse** funciona por navegador local en cada máquina y no necesita túnel ni conectores MCP.

---

## 6. Verificación y problemas frecuentes

Comprobar IPC local, eventos y catálogo de herramientas en el endpoint público:

```bash
# 1. Estado del IPC local (suscripciones activas)
curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status

# 2. Eventos expuestos en el endpoint público
curl -sS -X POST "https://<tu-host>/mcp/$(cat ~/.config/dots-acp/mcp-token)" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"events/list","params":{}}'

# 3. Herramientas expuestas en el endpoint público (t3_reply, proyecto, delegate)
curl -sS -X POST "https://<tu-host>/mcp/$(cat ~/.config/dots-acp/mcp-token)" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

| Síntoma | Causa probable | Solución |
|---|---|---|
| `GET /status` devuelve `{"subscriptions":0}` o `No hay ninguna suscripción activa a t3.prompt` | Falta pulsar **Connect** en el conector, falta suscribir el Dot, o la suscripción caducó (TTL 24h) mientras el daemon o el túnel estaban caídos. | Comprueba daemon + túnel, desconecta y vuelve a conectar el conector en ChatGPT (o reenvía el prompt de suscripción al Dot) y verifica `subscriptions >= 1`. |
| `HTTP 401` en el endpoint público o IPC | Token MCP o `ipc-token` distinto o mal copiado en la URL. | Revisa `~/.config/dots-acp/mcp-token` e `ipc-token` (o `DOTS_MCP_TOKEN` / `DOTS_IPC_TOKEN`). |
| Dejó de funcionar tras reiniciar (`trycloudflare.com`) | Quick Tunnel cambió de subdominio al reiniciar `cloudflared`. | Obtén la nueva URL con `journalctl` y actualízala en ChatGPT, o pasa a un **Named Tunnel** con dominio fijo. |
| El Dot no ve `delegate` o herramientas nuevas tras actualizar | ChatGPT conserva la caché anterior de `tools/list`. | Reinicia `dotmuse-mcp.service` y pulsa **Refresh tools** en el conector de ChatGPT. |

Para más diagnósticos (túnel caído, Muse sin chat nuevo, sesiones de navegador, `DOTS_DEBUG=1`), consulta [`docs/troubleshooting.md`](troubleshooting.md).
