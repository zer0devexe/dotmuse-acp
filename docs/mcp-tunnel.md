# Guía rápida: MCP, túnel HTTPS y varios dispositivos

Guía práctica para exponer `dots-acp serve` por HTTPS, dejarlo corriendo en segundo plano y usar tu Dot de ChatGPT en T3 Code desde uno o varios equipos.

---

## 1. Instalación y daemon MCP (`dots-acp serve`)

```bash
git clone https://github.com/zer0devexe/dotmuse-acp.git
cd dotmuse-acp
pnpm install
pnpm build
node bin/dots-acp.js serve
```

Al arrancar, el daemon escucha en loopback y crea dos tokens privados (`0600`) dentro de `~/.config/dots-acp/`:

- **MCP (`127.0.0.1:8787`):** endpoint `/mcp/<token>` (o `/mcp` con `Authorization: Bearer <token>`), autenticado con `mcp-token`.
- **IPC local (`127.0.0.1:8788`):** solo para procesos locales de T3 Code, autenticado con `ipc-token`.

> [!IMPORTANT]
> Expón por túnel **únicamente** el puerto `8787`. Deja el `8788` siempre en `127.0.0.1` y trata `https://<tu-host>/mcp/<token>` como una credencial privada.

---

## 2. Túnel HTTPS con Cloudflare (`cloudflared`)

### Opción A — Quick Tunnel (rápido o pruebas)

```bash
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787
```

Te da una URL `https://<aleatorio>.trycloudflare.com` al instante. Ten en cuenta que **cambia cada vez que reinicias `cloudflared`**, así que tendrás que actualizar el conector en ChatGPT si el proceso se reinicia.

### Opción B — Named Tunnel (recomendado para uso diario y varios dispositivos)

Asigna un subdominio fijo por equipo en tu dominio de Cloudflare apuntando a `http://127.0.0.1:8787` (por ejemplo `dotmuse-pc.tudominio.com`) y arráncalo con su token:

```bash
cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>
```

### Servicio en segundo plano en Linux (`systemd --user`)

Crea `~/.config/systemd/user/dotmuse-mcp-daemon.service`:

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

Crea `~/.config/systemd/user/dotmuse-cloudflared.service` (sustituye `ExecStart` por `cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>` si usas Named Tunnel):

```ini
[Unit]
Description=Cloudflare Tunnel for DotMuse MCP (127.0.0.1:8787)
After=network-online.target dotmuse-mcp-daemon.service
Wants=dotmuse-mcp-daemon.service

[Service]
ExecStart=/ruta/a/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Activa y arranca ambos servicios:

```bash
systemctl --user daemon-reload
systemctl --user enable --now dotmuse-mcp-daemon.service dotmuse-cloudflared.service
```

Para ver la URL activa del túnel (Named Tunnel vía `DOTS_TUNNEL_URL` o `~/.cloudflared/*.yml`, o Quick Tunnel vía las métricas de cloudflared) y los pasos para configurar el conector, ejecuta:

```bash
dots-acp tunnel-url
```

No imprime el token. Alternativa manual si usas Quick Tunnel:

```bash
echo "$(journalctl --user -u dotmuse-cloudflared.service -n 200 --no-pager | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n1)/mcp/$(cat ~/.config/dots-acp/mcp-token)"
```

---

## 3. Conectar en ChatGPT y elegir modo

1. En ChatGPT ve a **Ajustes → Apps y conectores** y añade un servidor MCP con `https://<tu-host>/mcp/<token>`.
2. Pulsa **Connect** y asegúrate de habilitarlo para tu Dot.

| Modo | Cómo funciona | Cuándo usarlo |
|---|---|---|
| **Navegador + herramientas MCP** (por defecto) | Envía prompts por Playwright y ejecuta herramientas por MCP al detectar el daemon en IPC. | No requiere suscripción a eventos ni cambios extra en el Dot. |
| **MCP Events (`t3.prompt`)** | Vía oficial sin navegador para el Dot: webhooks firmados `t3.prompt` + herramienta `t3_reply`. | Cuando quieras evitar la automatización del navegador en tu Dot. |

### Activar MCP Events (`t3.prompt`) en orden

1. Envía una sola vez este mensaje a tu Dot en ChatGPT:
   > Suscríbete al evento `t3.prompt` del conector MCP `<nombre-del-conector>`. Cuando recibas un evento `t3.prompt`, trata su campo `text` como un mensaje mío desde T3 Code y respóndelo llamando a `t3_reply` con el mismo `sessionId` y `turnId` (`done:true` en la última llamada). Responde siempre por `t3_reply`, no en el chat.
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

---

## 4. Varios dispositivos (PC, portátil, etc.)

- **Regla de oro:** usa **1 conector en ChatGPT + 1 túnel/subdominio + 1 `mcp-token` independiente por dispositivo**. Por ejemplo:
  - `dots-acp (pc)` → `https://dotmuse-pc.tudominio.com/mcp/<token-pc>`
  - `dots-acp (portatil)` → `https://dotmuse-portatil.tudominio.com/mcp/<token-portatil>`
- **Qué NO hacer:** nunca ejecutes el mismo Named Tunnel ni el mismo hostname en dos equipos a la vez; `toolToken`, IPC, las sesiones y `subscriptions.json` son locales a cada proceso.
- **Prompt multi-dispositivo para tu Dot:**
  > Cuando recibas un evento `t3.prompt`, responde llamando a `t3_reply` y usa las herramientas del proyecto (`list_dir`, `read_file`, `search`, `write_file`, `edit_file`, `run`, `gh`, `delegate`) **del mismo conector MCP que emitió el evento `t3.prompt`**, sin mezclar conectores ni responder en el chat.
- **Convivencia y límites:**
  - Un dispositivo apagado no afecta a los que están encendidos.
  - Un Dot tiene una sola conversación continua y el bloqueo de turno es local por máquina: evita lanzar dos turnos simultáneos al mismo segundo desde dos dispositivos distintos.
  - **Muse** funciona por navegador local en cada máquina y no necesita túnel ni conectores MCP.

---

## 5. Verificación y problemas frecuentes

Comprobar IPC local y endpoint público:

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.config/dots-acp/ipc-token)" http://127.0.0.1:8788/status
curl -sS -X POST "https://<tu-host>/mcp/$(cat ~/.config/dots-acp/mcp-token)" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"events/list","params":{}}'
```

| Síntoma | Causa probable | Solución |
|---|---|---|
| `GET /status` devuelve `{"subscriptions":0}` | Falta pulsar **Connect** en el conector o falta que el Dot se suscriba a `t3.prompt`. | Completa la conexión en ChatGPT y envía al Dot el prompt de suscripción citando el nombre exacto del conector. |
| `HTTP 401` en el endpoint público o IPC | Token MCP o `ipc-token` distinto o mal copiado en la URL. | Revisa `~/.config/dots-acp/mcp-token` e `ipc-token` (o `DOTS_MCP_TOKEN` / `DOTS_IPC_TOKEN`). |
| Dejó de funcionar tras reiniciar (`trycloudflare.com`) | Quick Tunnel cambió de subdominio al reiniciar `cloudflared`. | Obtén la nueva URL o pasa a un **Named Tunnel** con dominio fijo. |
| Error `No hay ninguna suscripción activa a t3.prompt` | Se activó `mcp-events` antes de completar la suscripción. | Verifica `subscriptions >= 1` en `/status` antes de fijar `"transport": "mcp-events"`. |
