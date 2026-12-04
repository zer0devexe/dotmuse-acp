#!/usr/bin/env node
// End-to-end smoke script for `delegate` over the real `bin/dots-acp.js` stdio ACP binary.
// Not executed by `pnpm test` (see test/README.md).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnAcpAgent } from "../helpers/acp-stdio-client.mjs";

const VALID_MODELS = ["friday", "jarvis"];
const EXPECTED_FILES = ["math.mjs", "format.mjs", "smoke.test.mjs"];
const squash = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

function usage() {
  return [
    "Uso: node test/live/delegate-smoke.mjs [friday|jarvis] [opciones]",
    "",
    "Opciones:",
    "  --model <friday|jarvis>   Modelo principal para session/set_config_option (por defecto: friday)",
    "  --timeout <ms>            Tiempo máximo de espera para session/prompt",
    "  --keep                    Conservar el directorio temporal al terminar",
    "  --stderr, --verbose       Mostrar stderr del agente en tiempo real",
    "  -h, --help                Mostrar esta ayuda",
    "",
    "Variables de entorno:",
    "  DOTS_ACP_FAKE_AGENT=1     Valida el flujo sin navegador usando un guion fake",
    "  DOTS_SMOKE_MODEL          Modelo por defecto si no se pasa por argumento",
    "  DOTS_SMOKE_TIMEOUT_MS     Timeout por defecto para session/prompt",
    "  DOTS_SMOKE_PROMPT         Sobrescribe el prompt enviado en session/prompt",
  ].join("\n");
}

function parseArgs(argv) {
  let model = process.env.DOTS_SMOKE_MODEL ?? "";
  let timeoutMs = process.env.DOTS_SMOKE_TIMEOUT_MS ? Number(process.env.DOTS_SMOKE_TIMEOUT_MS) : undefined;
  let keep = false;
  let showStderr = process.env.DOTS_DEBUG === "1";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--keep") {
      keep = true;
    } else if (arg === "--stderr" || arg === "--verbose") {
      showStderr = true;
    } else if (arg === "--model") {
      model = argv[++i] ?? "";
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--timeout" || arg === "--timeout-ms") {
      timeoutMs = Number(argv[++i]);
    } else if (arg.startsWith("--timeout=")) {
      timeoutMs = Number(arg.slice("--timeout=".length));
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = Number(arg.slice("--timeout-ms=".length));
    } else if (!arg.startsWith("-") && !model) {
      model = arg;
    } else {
      throw new Error(`Argumento no reconocido: ${arg}`);
    }
  }

  model = (model || "friday").trim().toLowerCase();
  if (!VALID_MODELS.includes(model)) {
    throw new Error(`Modelo no válido "${model}". Usa "friday" o "jarvis".`);
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`--timeout debe ser un número positivo en milisegundos.`);
  }
  return { model, timeoutMs, keep, showStderr };
}

function buildLivePrompt(other) {
  return [
    "Estamos en una carpeta temporal vacía para una prueba rápida de trabajo en equipo.",
    `Debes repartir esta tarea pequeña con ${other} usando obligatoriamente la herramienta delegate:`,
    "",
    '1. Crea tú mismo `math.mjs` exportando `export function add(a, b) { return a + b; }`.',
    `2. Usa la herramienta \`delegate\` con \`"assistant": "${other}"\` (NO crees \`format.mjs\` tú) para encargarle que cree \`format.mjs\` exportando \`export function formatSum(a, b, sum) { return \\\`\${a} + \${b} = \${sum}\\\`; }\`.`,
    '3. Espera a que termine el encargo antes de cerrar tu turno (usa `"wait": true` en `delegate`, o `"wait": true` en `delegate_status` si lanzaste el encargo con `"wait": false`).',
    '4. Crea `smoke.test.mjs` con `node:test` y `node:assert/strict` que importe `add` de `./math.mjs` y `formatSum` de `./format.mjs` y verifique `add(2, 3) === 5` y `formatSum(2, 3, 5) === "2 + 3 = 5"`.',
    "5. Ejecuta `node --test smoke.test.mjs` con `run` y comprueba que pasa.",
    "6. Responde con un resumen breve solo cuando existan los tres archivos, el encargo haya terminado y el test pase.",
  ].join("\n");
}

function buildFakeScriptPrompt(other) {
  const tools = (...calls) => calls.map((c) => "```tool\n" + JSON.stringify(c) + "\n```").join("\n");
  const script = (...steps) => "SCRIPT:" + JSON.stringify(steps);

  const mathContent = "export function add(a, b) {\n  return a + b;\n}\n";
  const formatContent = "export function formatSum(a, b, sum) {\n  return `${a} + ${b} = ${sum}`;\n}\n";
  const testContent = [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'import { add } from "./math.mjs";',
    'import { formatSum } from "./format.mjs";',
    "",
    'test("add and formatSum work together", () => {',
    "  const sum = add(2, 3);",
    "  assert.equal(sum, 5);",
    '  assert.equal(formatSum(2, 3, sum), "2 + 3 = 5");',
    "});",
    "",
  ].join("\n");

  const childTask = script(
    { reply: tools({ name: "write_file", path: "format.mjs", content: formatContent }), delay: 150 },
    "Hecho: creado format.mjs con formatSum.",
  );

  return script(
    tools(
      { name: "delegate", assistant: other, task: childTask, wait: false },
      { name: "write_file", path: "math.mjs", content: mathContent },
    ),
    tools({ name: "delegate_status", id: "d1", wait: true }),
    tools(
      { name: "write_file", path: "smoke.test.mjs", content: testContent },
      { name: "run", command: "node --test smoke.test.mjs" },
    ),
    `Listo: creé math.mjs y smoke.test.mjs, delegué format.mjs a ${other} y el test pasa.`,
  );
}

function extractUpdateText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => item?.content?.text ?? item?.text ?? "")
    .filter((t) => typeof t === "string" && t.length > 0)
    .join("\n");
}

function previewText(text, maxChars = 220) {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact;
}

function mapStateLabel(label) {
  const s = label.trim().toLowerCase();
  if (s.startsWith("terminado")) return "done";
  if (s.startsWith("en cola")) return "queued";
  if (s.startsWith("trabajando")) return "running";
  if (s.startsWith("falló") || s.startsWith("fallo")) return "failed";
  if (s.startsWith("cancelado")) return "cancelled";
  if (s.startsWith("tiempo agotado")) return "timeout";
  return undefined;
}

function pickAllowOptionId(options) {
  if (!Array.isArray(options) || options.length === 0) return "allow";
  const allowOnce = options.find((o) => o?.optionId === "allow" || o?.kind === "allow_once");
  if (allowOnce?.optionId) return allowOnce.optionId;
  const allowAny = options.find((o) => typeof o?.kind === "string" && o.kind.startsWith("allow"));
  return allowAny?.optionId ?? options[0]?.optionId ?? "allow";
}

function recordDelegationOutput(delegations, text, afterTurn) {
  const updateState = (id, state) => {
    const prev = delegations.get(id);
    const next = prev ?? { id, state, finishedBeforeTurnEnd: false };
    // Never regress a delegation already observed in a terminal state back to queued/started.
    const terminal = new Set(["done", "failed", "cancelled", "timeout"]);
    if (!prev || !terminal.has(prev.state) || terminal.has(state)) {
      next.state = state;
    }
    if (state === "done" && !afterTurn) {
      next.finishedBeforeTurnEnd = true;
    }
    delegations.set(id, next);
  };

  // Single delegation header from `describe()`: "[encargo d1 · Name · terminado en 1 s]"
  const header = /^(?:error:\s*)?\[encargo (d\d+) · [^·]+ · ([^\]]+)\]/m.exec(text);
  if (header) {
    const state = mapStateLabel(header[2]);
    if (state) updateState(header[1], state);
  }

  // Async launch reply: "Encargo d1 enviado a ..."
  const launched = /^Encargo (d\d+) enviado a\b/m.exec(text);
  if (launched) {
    if (!delegations.has(launched[1])) {
      updateState(launched[1], "started");
    }
  }

  // Stopped waiting while task is still running: "error: dejaste de esperar al encargo d1..."
  const abandoned = /^error: dejaste de esperar al encargo (d\d+)\b/m.exec(text);
  if (abandoned) {
    updateState(abandoned[1], "running");
  }

  // List reply from `delegate_status` without id: "- d1 → Name: terminado en 1 s — ..."
  const listRe = /^- (d\d+) → [^:]+:\s*([^—\n]+)/gm;
  let match;
  while ((match = listRe.exec(text))) {
    const state = mapStateLabel(match[2]);
    if (state) updateState(match[1], state);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n\n${usage()}`);
    process.exitCode = 1;
    return;
  }

  const fakeAgent = process.env.DOTS_ACP_FAKE_AGENT === "1";
  const other = opts.model === "friday" ? "jarvis" : "friday";
  const timeoutMs = opts.timeoutMs ?? (fakeAgent ? 30_000 : 10 * 60_000);
  const cwd = fs.mkdtempSync(join(tmpdir(), "dots-acp-delegate-smoke-"));
  const fakeDataDir = fakeAgent ? fs.mkdtempSync(join(tmpdir(), "dots-acp-delegate-smoke-data-")) : undefined;

  console.log(`[smoke] modo=${fakeAgent ? "fake-agent (DOTS_ACP_FAKE_AGENT=1)" : "live"} modelo=${opts.model} compañero=${other}`);
  console.log(`[smoke] cwd=${cwd}`);

  const toolCalls = new Map();
  const delegations = new Map();
  const lateEvents = [];
  let turnFinished = false;
  let inMessageStream = false;
  let assistantMessage = "";
  let permissionCount = 0;

  const endMessageLine = () => {
    if (inMessageStream) {
      if (!assistantMessage.endsWith("\n")) process.stdout.write("\n");
      inMessageStream = false;
    }
  };

  let client;
  const handleSignal = (sig) => {
    endMessageLine();
    console.error(`[smoke] señal ${sig} recibida, cerrando agente...`);
    void client?.close({ timeoutMs: 2000 }).catch(() => {}).finally(() => process.exit(130));
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const spawnEnv = fakeAgent
    ? {
        DOTS_ACP_FAKE: "1",
        DOTS_ACP_FAKE_AGENT: "1",
        DOTS_ACP_FAKE_SHARED: process.env.DOTS_ACP_FAKE_SHARED ?? "chatgpt",
        DOTS_TRANSPORT: "browser",
        DOTS_TOOLS: "1",
        DOTS_MCP_TOOLS: "0",
        DOTS_DATA_DIR: fakeDataDir,
        DOTS_CONFIG_DIR: fakeDataDir,
      }
    : undefined;

  let failures = [];
  let promptResult;
  const startedAt = Date.now();

  try {
    client = spawnAcpAgent({
      fake: fakeAgent,
      env: spawnEnv,
      onStderr: opts.showStderr ? (chunk) => process.stderr.write(chunk) : undefined,
      onMessage(msg) {
        const hasId = Object.prototype.hasOwnProperty.call(msg, "id");

        if (hasId && msg.method === "session/request_permission") {
          permissionCount++;
          const title = msg.params?.toolCall?.title ?? "(sin título)";
          const optionId = pickAllowOptionId(msg.params?.options);
          if (turnFinished) {
            lateEvents.push(`session/request_permission tras fin de turno: ${title}`);
          }
          endMessageLine();
          console.log(`[permission] auto-allow (${optionId}): ${title}`);
          if (client.child.exitCode === null) {
            client.respond(msg.id, { outcome: { outcome: "selected", optionId } });
          }
          return;
        }

        if (!hasId && msg.method === "session/update") {
          const u = msg.params?.update;
          if (!u) return;

          if (u.sessionUpdate === "agent_message_chunk") {
            const text = u.content?.type === "text" ? String(u.content.text ?? "") : "";
            if (!text) return;
            if (!inMessageStream) {
              process.stdout.write("[message] ");
              inMessageStream = true;
            }
            process.stdout.write(text);
            assistantMessage += text;
            return;
          }

          if (u.sessionUpdate === "tool_call") {
            endMessageLine();
            const title = String(u.title ?? "");
            const rawName = typeof u.rawInput?.name === "string" ? u.rawInput.name : "";
            const isChild = title.includes(" › ");
            const isDelegate = !isChild && (rawName === "delegate" || title.startsWith("delegate → "));
            const isDelegateStatus = !isChild && (rawName === "delegate_status" || title.startsWith("delegate_status:"));
            const entry = {
              toolCallId: u.toolCallId,
              title,
              kind: u.kind ?? "other",
              rawInput: u.rawInput,
              status: u.status ?? "pending",
              text: "",
              isChild,
              isDelegate,
              isDelegateStatus,
              updatedAfterTurn: turnFinished,
            };
            toolCalls.set(u.toolCallId, entry);
            if (turnFinished) {
              lateEvents.push(`tool_call tras fin de turno: ${title}`);
            }
            console.log(`[tool_call] ${String(u.toolCallId).slice(0, 8)} (${entry.status}) [${entry.kind}] ${title}`);
            return;
          }

          if (u.sessionUpdate === "tool_call_update") {
            endMessageLine();
            const entry = toolCalls.get(u.toolCallId) ?? {
              toolCallId: u.toolCallId,
              title: "",
              kind: "other",
              rawInput: undefined,
              status: "pending",
              text: "",
              isChild: false,
              isDelegate: false,
              isDelegateStatus: false,
              updatedAfterTurn: false,
            };
            if (u.status) entry.status = u.status;
            const text = extractUpdateText(u.content);
            if (text) entry.text = text;
            if (turnFinished) {
              entry.updatedAfterTurn = true;
              lateEvents.push(`tool_call_update (${entry.status}) tras fin de turno: ${entry.title || u.toolCallId}`);
            }
            toolCalls.set(u.toolCallId, entry);
            if (text && (entry.isDelegate || entry.isDelegateStatus)) {
              recordDelegationOutput(delegations, text, turnFinished);
            }
            const summary = previewText(text);
            console.log(
              `[tool_call_update] ${String(u.toolCallId).slice(0, 8)} (${u.status ?? entry.status})${entry.title ? ` ${entry.title}` : ""}${summary ? ` -> ${summary}` : ""}`,
            );
          }
        }
      },
    });

    const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 30_000 });
    console.log(`[acp] initialize ok: ${init?.agentInfo?.name ?? "dots-acp"} (${init?.agentInfo?.title ?? ""})`);

    const session = await client.call("session/new", { cwd, mcpServers: [] }, { timeoutMs: 30_000 });
    const { sessionId } = session;
    console.log(`[acp] session/new ok: ${sessionId}`);

    const configRes = await client.call(
      "session/set_config_option",
      { sessionId, configId: "model", value: opts.model },
      { timeoutMs: 30_000 },
    );
    const modelOption = configRes?.configOptions?.find((c) => c.id === "model");
    const activeChoice = modelOption?.options?.find((o) => o.value === modelOption.currentValue);
    console.log(
      `[acp] session/set_config_option model=${opts.model} -> ${activeChoice ? `${activeChoice.name} (${activeChoice.value})` : modelOption?.currentValue ?? opts.model}`,
    );

    const otherIndex = other === "friday" ? 0 : 1;
    const otherChoice = modelOption?.options?.[otherIndex];
    const acceptableOtherTargets = new Set(
      [other, other === "friday" ? "dot" : "muse", otherChoice?.value, otherChoice?.name]
        .filter(Boolean)
        .map(squash),
    );

    const promptText = process.env.DOTS_SMOKE_PROMPT ?? (fakeAgent ? buildFakeScriptPrompt(other) : buildLivePrompt(other));
    console.log(`[acp] enviando session/prompt (timeout=${timeoutMs}ms)...`);
    promptResult = await client.call(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: promptText }] },
      { timeoutMs },
    );
    turnFinished = true;
    endMessageLine();

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`[acp] session/prompt terminado: stopReason=${promptResult?.stopReason} (${elapsedSec}s, permisos=${permissionCount})`);

    // Brief quiet window to catch orphan tool/permission events from a still-running delegation.
    await delay(250);

    // 1. Verify stopReason
    if (promptResult?.stopReason !== "end_turn") {
      failures.push(`stopReason esperado "end_turn", recibido ${JSON.stringify(promptResult?.stopReason)}`);
    }

    // 2. Verify delegate calls occurred and targeted the other assistant
    const allCalls = [...toolCalls.values()];
    const delegateCalls = allCalls.filter((c) => c.isDelegate);
    if (delegateCalls.length === 0) {
      failures.push("No se registró ninguna llamada a la herramienta delegate.");
    } else {
      const targetedOther = delegateCalls.some((c) => {
        const fromInput = typeof c.rawInput?.assistant === "string" ? squash(c.rawInput.assistant) : "";
        const titleMatch = /^delegate → ([^:]+):/.exec(c.title);
        const fromTitle = titleMatch ? squash(titleMatch[1]) : "";
        return acceptableOtherTargets.has(fromInput) || acceptableOtherTargets.has(fromTitle);
      });
      if (!targetedOther) {
        failures.push(
          `Ninguna llamada a delegate apuntó al otro asistente (${other}); llamadas vistas: ${delegateCalls.map((c) => c.title).join("; ")}`,
        );
      }
      for (const call of delegateCalls) {
        if (call.status !== "completed") {
          failures.push(`La llamada delegate "${call.title}" terminó en estado "${call.status}" (se esperaba "completed").`);
        }
      }
    }

    // 3. Verify every delegation finished BEFORE the turn ended
    if (delegations.size === 0) {
      failures.push("No se observó ningún encargo completado (no se encontró id de encargo en las salidas de delegate/delegate_status).");
    } else {
      for (const d of delegations.values()) {
        if (d.state !== "done" || !d.finishedBeforeTurnEnd) {
          failures.push(
            `El turno terminó antes de que acabara el encargo ${d.id} (estado=${d.state}, terminadoAntesDelFinDeTurno=${d.finishedBeforeTurnEnd}).`,
          );
        }
      }
    }

    // 4. Verify no tool call (parent or delegated child) stayed in-flight when the turn ended
    const unfinishedCalls = allCalls.filter((c) => c.status !== "completed" && c.status !== "failed");
    for (const c of unfinishedCalls) {
      failures.push(`La herramienta "${c.title || c.toolCallId}" seguía en estado "${c.status}" al terminar el turno.`);
    }
    for (const evt of lateEvents) {
      failures.push(`Actividad tardía después de cerrar el turno: ${evt}`);
    }

    // 5. Verify expected files exist and are non-empty
    for (const relPath of EXPECTED_FILES) {
      const absPath = join(cwd, relPath);
      if (!fs.existsSync(absPath)) {
        failures.push(`Falta el archivo esperado: ${relPath}`);
      } else if (fs.statSync(absPath).size === 0) {
        failures.push(`El archivo esperado está vacío: ${relPath}`);
      }
    }

    // 6. Run the generated test file to confirm it passes
    const testFile = join(cwd, "smoke.test.mjs");
    if (fs.existsSync(testFile)) {
      const testRun = spawnSync(process.execPath, ["--test", testFile], {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
      });
      if (testRun.status !== 0) {
        failures.push(
          `Falló \`node --test smoke.test.mjs\` (exit=${testRun.status}):\n${(testRun.stdout || "") + (testRun.stderr || "")}`.trim(),
        );
      } else {
        console.log("[verify] node --test smoke.test.mjs OK");
      }
    }

    // 7. Verify stdout JSON-RPC purity
    if (client.stdoutViolations.length > 0) {
      failures.push(`stdout no fue JSON-RPC puro:\n  - ${client.stdoutViolations.join("\n  - ")}`);
    }
  } catch (err) {
    endMessageLine();
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    if (client) {
      try {
        const exitInfo = await client.close({ timeoutMs: 5000 });
        if (exitInfo.code !== 0) {
          failures.push(`El agente terminó con código ${exitInfo.code} (signal=${exitInfo.signal}).`);
        }
      } catch (closeErr) {
        failures.push(`Error cerrando el agente: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
      }
    }
  }

  console.log("\n[smoke] resumen:");
  console.log(`  - encargos: ${delegations.size ? [...delegations.values()].map((d) => `${d.id}=${d.state}`).join(", ") : "(ninguno)"}`);
  console.log(`  - herramientas: ${toolCalls.size} (${[...toolCalls.values()].filter((c) => c.isChild).length} del asistente delegado)`);
  console.log(`  - archivos: ${EXPECTED_FILES.map((f) => `${f}:${fs.existsSync(join(cwd, f)) ? "ok" : "falta"}`).join(", ")}`);

  if (fakeDataDir) {
    fs.rmSync(fakeDataDir, { force: true, recursive: true });
  }
  const keepDir = opts.keep || failures.length > 0;
  if (!keepDir) {
    fs.rmSync(cwd, { force: true, recursive: true });
  } else {
    console.log(`  - directorio conservado: ${cwd}`);
  }

  if (failures.length > 0) {
    console.error("\n[smoke] FALLÓ:");
    for (const reason of failures) {
      console.error(`  - ${reason}`);
    }
    if (!opts.showStderr && client?.stderr?.trim()) {
      console.error(`\n[smoke] stderr del agente:\n${client.stderr.trim()}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log("\n[smoke] OK");
}

await main();
