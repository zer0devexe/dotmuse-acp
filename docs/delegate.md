# Trabajo en equipo: herramienta `delegate`

Desde un único chat en T3 Code, un asistente (**F.R.I.D.A.Y / Dot** o **J.A.R.V.I.S / Muse**) puede encargar subtareas al otro asistente —o J.A.R.V.I.S a sí mismo si Muse consigue abrir un chat nuevo— sin que tengas que abrir otro hilo ni coordinar manualmente.

Ejemplos típicos:
- *«J.A.R.V.I.S: implementa los tests en `src/__tests__/api.test.ts` mientras yo termino los modelos»*
- *«F.R.I.D.A.Y: revisa mis cambios en `src/db.ts` y busca casos límite»*

---

## 1. Herramientas disponibles

### `delegate`

```json
{
  "name": "delegate",
  "assistant": "friday | jarvis",
  "task": "Instrucciones autocontenidas: qué hacer, en qué archivos y cómo verificarlo",
  "wait": true
}
```

- **`assistant`**: acepta `"friday"` (ChatGPT Dot) o `"jarvis"` (Meta Muse). También reconoce los identificadores (`dot`, `muse` o los configurados en `config.json` → `ids`) y los nombres configurados (`config.json` → `names`, ignorando mayúsculas y puntuación, p. ej. `"F.R.I.D.A.Y"` o `"J.A.R.V.I.S"`).
- **`task`**: descripción **autocontenida**. El asistente encargado trabaja en una sesión interna nueva y **no ve** el historial de la conversación principal.
- **`wait`** *(opcional, por defecto `true`)*:
  - `true`: el asistente que delega espera y recibe directamente la respuesta final del encargado.
  - `false`: recibe un identificador (`d1`, `d2`…) y puede seguir trabajando en paralelo mientras el encargado avanza.

### `delegate_status`

```json
{
  "name": "delegate_status",
  "id": "d1",
  "wait": true
}
```

- Sin `id`: lista todos los encargos de la sesión y su estado (`en cola`, `trabajando`, `terminado`, `falló`, `cancelado`, `tiempo agotado`).
- Con `id`: muestra el estado o el resultado del encargo (recortado a 12 000 caracteres).
- Con `"wait": true`: bloquea hasta que el encargo termine y devuelve el resultado final.

---

## 2. Cómo funciona por dentro

1. **Misma carpeta de proyecto (`cwd`), sesión separada:** el encargado trabaja en el mismo directorio que el chat principal y usa sus herramientas habituales (conector MCP en F.R.I.D.A.Y si está activo, o bloques ```` ```tool ```` en navegador para J.A.R.V.I.S).
2. **Transparencia en tu chat:** las llamadas a herramientas y las solicitudes de permiso del encargado aparecen en el chat principal prefijadas con su nombre (por ejemplo, `J.A.R.V.I.S › run: pnpm test`). Su texto intermedio no se mezcla con la respuesta principal: llega resumido al asistente que delegó como resultado de la herramienta.
3. **Permisos:**
   - `delegate` pide permiso en T3 Code (tipo `other`) mostrando destino y resumen de la tarea. Si eliges **Permitir siempre**, no volverá a preguntar en ese chat.
   - Las aprobaciones de **Permitir siempre** concedidas en el chat principal (p. ej. `write_file` o `run`) también aplican a sus encargados.
   - `delegate_status` no pide permiso.
   - Si una petición de permiso llega justo sin turno activo en T3 Code, el encargado espera al siguiente turno en lugar de fallar; si falla por otro motivo, se le informa de que no fue un rechazo del usuario para que continúe con lo que no requiere permiso.
4. **El turno no cierra con encargos pendientes:** si el asistente intenta terminar su respuesta mientras algún encargo sigue `en cola`/`trabajando` o terminó sin haberse recogido:
   - T3 Code muestra una llamada en curso `Esperando encargos: d1 → …` con progreso periódico.
   - Al terminar todos, `dots-acp` envía al asistente los resultados (`[dots-acp] Encargos terminados: ... Integra, verifica (ejecuta tests) y termina el trabajo.`) para que los integre en el mismo turno (hasta **4 rondas**; superado ese límite, muestra los resultados directamente al usuario).
   - La espera se hace fuera del bloqueo de conversación web del asistente, para no impedir que otro encargo avance.

---

## 3. Límites y reglas de seguridad

| Regla | Valor por defecto | Variable de entorno |
|---|---|---|
| Profundidad máxima de delegación | `1` (un encargado **no** puede delegar) | — |
| Encargos activos o en cola por chat | `2` (máximo configurable: `8`) | `DOTS_DELEGATE_MAX_ACTIVE` |
| Tiempo máximo por encargo | `1200000` ms (20 min) | `DOTS_DELEGATE_TIMEOUT_MS` |
| Encargos retenidos en memoria por chat | `20` (recoge resultados terminados para liberar hueco) | — |

- **Cancelación en cascada:** pulsar **Stop** en T3 Code (`session/cancel`) o cerrar el agente cancela también todos los encargos activos de esa sesión, tanto los lanzados con `wait: true` como con `wait: false`.
- **Conversación compartida y autodelegación:**
  - **Dot (ChatGPT)** siempre comparte una única conversación continua (`chatgpt.com/dots/home`, también en modo `mcp-events`). Por ello, **autodelegarse a F.R.I.D.A.Y se rechaza siempre** sin preguntar al usuario (el encargo no empezaría hasta cerrar el turno).
  - **Muse (Meta)** puede autodelegarse solo si consiguió abrir un chat nuevo aislado para la sesión. Si Muse cayó en modo conversación compartida (ver [`docs/troubleshooting.md`](troubleshooting.md#3-muse-sin-chat-nuevo-no_button--conversación-compartida)), la autodelegación también se rechaza y los encargos hacia Muse se ejecutan en serie.
  - **Prevención de interbloqueos:** `dots-acp` detecta y rechaza ciclos de espera recíprocos entre conversaciones compartidas.

---

## 4. `delegate` en F.R.I.D.A.Y por MCP (`dots-acp serve`)

Cuando F.R.I.D.A.Y usa el conector MCP (`dots-acp serve`), el daemon publica `delegate` y `delegate_status` en `tools/list` junto a las demás herramientas del proyecto, protegidas con el mismo `toolToken` de turno.

- El daemon solicita el permiso al chat en T3 Code y reenvía la ejecución por IPC al proceso ACP de la sesión (que es quien crea la sesión interna).
- Si el cliente MCP de ChatGPT corta por timeout una llamada larga con `wait: true`, el encargo **sigue ejecutándose** en el proceso ACP y F.R.I.D.A.Y puede recuperar el resultado con `delegate_status`.
- **Importante tras actualizar `dotmuse-acp`:** si ya tenías el conector MCP conectado en ChatGPT antes de que existiera `delegate`, reinicia `dots-acp serve` y pulsa **Refresh tools** en ChatGPT (**Ajustes → Apps y conectores → tu conector**) para que ChatGPT descargue la lista actualizada de herramientas. Consulta [`docs/troubleshooting.md`](troubleshooting.md#4-refresh-tools-en-chatgpt-herramientas-faltantes-o-desactualizadas).
