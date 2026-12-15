import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  acpChatIdFromPaneId,
  availableLocalChatAgents,
  chatDisplayState,
  filterConfigChoices,
  findEffortConfigOption,
  initialChatViewState,
  isAcpPane,
  isAcpPaneId,
  paneInitialAlwaysApprove,
  parseInlineCodeSegments,
  parseSafeMessageBlocks,
  reconcileChatAgentId,
  reduceChatEvent,
  resolveChatLaunchTarget,
  resolveStartedChatAgent,
  type AcpChatEvent,
} from "../src/lib/acp-chat.ts";
import { consumeAcpFetchStream, createSseBufferParser } from "../src/lib/acp-sse.ts";

test("detecta ids y panes de chat ACP", () => {
  assert.equal(isAcpPaneId("acp:c-ab12"), true);
  assert.equal(isAcpPaneId("acp:"), false);
  assert.equal(isAcpPaneId("hc:t1"), false);
  assert.equal(isAcpPane({ backend: "acp", paneId: "x" }), true);
  assert.equal(isAcpPane({ paneId: "acp:c-1" }), true);
  assert.equal(isAcpPane({ paneId: "%1" }), false);
  assert.equal(acpChatIdFromPaneId("acp:c-ab12"), "c-ab12");
  // Item H: carpeta explícita o proyecto requerido (nunca cae silenciosamente a "~")
  assert.equal(resolveChatLaunchTarget("", ""), null);
  assert.equal(resolveChatLaunchTarget("", "   "), null);
  assert.deepEqual(resolveChatLaunchTarget("mi-repo", ""), { projectId: "mi-repo" });
  assert.deepEqual(resolveChatLaunchTarget("", " ~/Developer/app "), { cwd: "~/Developer/app" });
});

test("reduceChatEvent procesa un turno completo con merge de herramientas y streaming", () => {
  const events: AcpChatEvent[] = [
    {
      type: "session",
      name: "OpenCode",
      version: "2.4.5",
      model: "zai/glm-5.3",
      mode: "build",
      effort: "default",
      cwd: "~/repo",
      configOptions: [{ id: "mode", name: "Mode", category: "mode", currentValue: "build", options: [{ value: "build", name: "Build" }] }],
    },
    { type: "user", text: "corre date" },
    { type: "turn", state: "started" },
    { type: "thought-delta", messageId: "th-1", text: "Voy a " },
    { type: "thought-delta", messageId: "th-1", text: "correr date." },
    { type: "tool", id: "t1", title: "date", kind: "execute", status: "in_progress", command: "date" },
    { type: "tool", id: "t1", status: "completed", output: "Sun Dec 13\n" },
    { type: "title", title: "Ejecutar date" },
    { type: "message-delta", messageId: "m1", text: "Salió " },
    { type: "message-delta", messageId: "m1", text: "`Sun Dec 13`" },
    { type: "usage", used: 1200, size: 100000 },
    { type: "turn", state: "ended", stopReason: "end_turn" },
  ];

  let st = initialChatViewState();
  for (const ev of events) st = reduceChatEvent(st, ev);

  assert.equal(st.agentName, "OpenCode");
  assert.equal(st.title, "Ejecutar date");
  assert.equal(st.model, "zai/glm-5.3");
  assert.equal(st.mode, "build");
  assert.equal(st.turnActive, false);
  assert.deepEqual(st.usage, { used: 1200, size: 100000 });
  assert.equal(st.items.length, 4);
  const tool = st.items[2] as Extract<(typeof st.items)[number], { kind: "tool" }>;
  assert.equal(tool.title, "date");
  assert.equal(tool.toolKind, "execute");
  assert.equal(tool.command, "date");
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "Sun Dec 13\n");
  const msg = st.items[3] as Extract<(typeof st.items)[number], { kind: "message" }>;
  assert.equal(msg.text, "Salió `Sun Dec 13`");
  assert.equal(st.lastPreview, "Salió `Sun Dec 13`");
});

test("replay truncado que termina en turn started se reconcilia con session.turnInProgress", () => {
  // Caso 1: el historial truncado contiene turn started pero el turno ya terminó en el servidor
  let st = initialChatViewState();
  st = reduceChatEvent(st, { type: "turn", state: "started" });
  assert.equal(st.turnActive, true);
  st = reduceChatEvent(st, { type: "session", turnInProgress: false, ended: false });
  assert.equal(st.turnActive, false);
  assert.equal(chatDisplayState(st, true).label, "listo");

  // Caso 2: turn started fue truncado, pero el servidor sigue en un turno activo
  let st2 = initialChatViewState();
  st2 = reduceChatEvent(st2, { type: "message-delta", messageId: "m1", text: "parcial" });
  st2 = reduceChatEvent(st2, { type: "session", turnInProgress: true, ended: false });
  assert.equal(st2.turnActive, true);
  assert.equal(chatDisplayState(st2, true).label, "trabajando");
});

test("fixture real del spike (OpenCode v2.4.5): herramienta fusionada, pensamiento, mensaje y uso", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/acp-spike-sample.json", import.meta.url), "utf8"),
  ) as { events: AcpChatEvent[] };

  let st = initialChatViewState();
  for (const ev of fixture.events) st = reduceChatEvent(st, ev);

  assert.equal(st.title, "Run the date command");
  assert.equal(st.turnActive, false);
  assert.deepEqual(st.usage, { used: 48085, size: 1000000 });
  assert.equal(st.items.length, 4); // user, tool, thought, message
  const tool = st.items[1] as Extract<(typeof st.items)[number], { kind: "tool" }>;
  assert.equal(tool.title, "date");
  assert.equal(tool.toolKind, "execute");
  assert.equal(tool.command, "date");
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "Sun Dec 13 17:08:05 AST 2026\n");
  const thought = st.items[2] as Extract<(typeof st.items)[number], { kind: "thought" }>;
  assert.equal(thought.text, "Simple task - just report what date printed in one short sentence.");
  const msg = st.items[3] as Extract<(typeof st.items)[number], { kind: "message" }>;
  assert.equal(msg.text, "It printed `Sun Dec 13 17:08:05 AST 2026` — the current date and time.");
});

test("fusiona user_message_chunk con el mismo messageId durante replay de session/load", () => {
  let st = initialChatViewState();
  st = reduceChatEvent(st, { type: "user", messageId: "u-1", text: "Hola " });
  st = reduceChatEvent(st, { type: "user", messageId: "u-1", text: "mundo" });
  st = reduceChatEvent(st, { type: "user", messageId: "u-2", text: "Segundo" });
  assert.equal(st.items.length, 2);
  assert.equal((st.items[0] as Extract<(typeof st.items)[number], { kind: "user" }>).text, "Hola mundo");
  assert.equal((st.items[1] as Extract<(typeof st.items)[number], { kind: "user" }>).text, "Segundo");
});

test("permisos y estados visibles (blocked, working, ended · resumable)", () => {
  let st = initialChatViewState();
  st = reduceChatEvent(st, { type: "turn", state: "started" });
  assert.equal(chatDisplayState(st, true).label, "trabajando");

  st = reduceChatEvent(st, {
    type: "ask",
    id: "p1",
    title: "¿Escribir archivo?",
    options: [
      { id: "allow", label: "Permitir" },
      { id: "deny", label: "Denegar" },
    ],
  });
  assert.equal(st.openAsks, 1);
  assert.equal(chatDisplayState(st, true).label, "esperando permiso");

  st = reduceChatEvent(st, { type: "ask-closed", id: "p1", optionId: "allow" });
  assert.equal(st.openAsks, 0);
  assert.equal(chatDisplayState(st, true).label, "trabajando");

  st = reduceChatEvent(st, { type: "agent-exit", code: 0, signal: "SIGTERM", resumable: true });
  assert.equal(st.ended, true);
  assert.equal(st.resumable, true);
  assert.equal(chatDisplayState(st, false).label, "terminado · se puede reanudar");
});

test("parseSafeMessageBlocks y parseInlineCodeSegments soportan fences, streaming y código inline sin HTML", () => {
  const raw = 'Mira <img src=x onerror=alert(1)> y `const a = 1`:\n```ts\nconsole.log("hi");\n```\nFin.';
  const blocks = parseSafeMessageBlocks(raw);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].kind, "prose");
  assert.deepEqual(blocks[1], { kind: "code", lang: "ts", code: 'console.log("hi");' });
  assert.deepEqual(blocks[2], { kind: "prose", text: "\nFin." });

  const segs = parseInlineCodeSegments(blocks[0].kind === "prose" ? blocks[0].text : "");
  assert.deepEqual(segs, [
    { kind: "text", text: "Mira <img src=x onerror=alert(1)> y " },
    { kind: "code", text: "const a = 1" },
    { kind: "text", text: ":\n" },
  ]);

  const streaming = parseSafeMessageBlocks("Antes\n```bash\necho 1");
  assert.equal(streaming.length, 2);
  assert.deepEqual(streaming[1], { kind: "code", lang: "bash", code: "echo 1" });
});

test("filterConfigChoices incluye siempre el modelo activo primero con búsqueda vacía y busca entre 500+", () => {
  const models = Array.from({ length: 520 }, (_, i) => ({
    value: `provider-${i % 10}/model-${i}`,
    name: `Provider ${i % 10} · Model ${i}`,
  }));
  models.push({ value: "zai-coding-plan/glm-5.3-flash", name: "GLM 5.3 Flash" });

  // Con búsqueda vacía, el modelo activo (índice 520) aparece en la primera fila y sin duplicados
  const emptyWithCurrent = filterConfigChoices(models, "", 60, "zai-coding-plan/glm-5.3-flash");
  assert.equal(emptyWithCurrent.length, 60);
  assert.equal(emptyWithCurrent[0].value, "zai-coding-plan/glm-5.3-flash");
  assert.equal(new Set(emptyWithCurrent.map((m) => m.value)).size, 60);

  const hits = filterConfigChoices(models, "glm flash", 60, "zai-coding-plan/glm-5.3-flash");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].value, "zai-coding-plan/glm-5.3-flash");
});

test("consumeAcpFetchStream y createSseBufferParser manejan chunks partidos, 401 y abort en desmontaje", async () => {
  // 1. Parser puro con límites arbitrarios, CRLF y keepalive
  const parsed: string[] = [];
  const parser = createSseBufferParser((d) => parsed.push(d));
  parser.push(": keepalive\r\n\r\ndata: {\"a\":");
  parser.push("1}\n\ndata: {\"b\":\"ñ");
  parser.push("\"}\n\n");
  assert.deepEqual(parsed, ['{"a":1}', '{"b":"ñ"}']);

  // 2. fetch simulado con chunks partidos + UTF-8 partido
  const enc = new TextEncoder();
  const fullBytes = enc.encode('data: {"type":"title","title":"Café"}\n\n: ping\n\ndata: {"type":"turn","state":"ended"}\n\n');
  const fakeFetchChunked: typeof fetch = async () =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          // Partir exactamente en medio de un carácter UTF-8 multibyte (é = 0xc3 0xa9)
          const cut = fullBytes.indexOf(0xc3) + 1;
          ctrl.enqueue(fullBytes.subarray(0, cut));
          ctrl.enqueue(fullBytes.subarray(cut, cut + 12));
          ctrl.enqueue(fullBytes.subarray(cut + 12));
          ctrl.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );

  const received: string[] = [];
  let opened = false;
  const ac1 = new AbortController();
  const res1 = await consumeAcpFetchStream({
    url: "/api/chat-events?id=c-1",
    headers: { authorization: "Bearer mt3k_dev_test" },
    signal: ac1.signal,
    fetchFn: fakeFetchChunked,
    onOpen: () => { opened = true; },
    onData: (d) => received.push(d),
  });
  assert.equal(res1, "eof");
  assert.equal(opened, true);
  assert.deepEqual(
    received.map((x) => JSON.parse(x)),
    [{ type: "title", title: "Café" }, { type: "turn", state: "ended" }],
  );

  // 3. HTTP 401 dispara onUnauthorized y retorna "unauthorized"
  let unauthorized = false;
  const ac2 = new AbortController();
  const res2 = await consumeAcpFetchStream({
    url: "/api/chat-events?id=c-1",
    headers: {},
    signal: ac2.signal,
    fetchFn: async () => new Response(JSON.stringify({ ok: false }), { status: 401 }),
    onData: () => {},
    onUnauthorized: () => { unauthorized = true; },
  });
  assert.equal(res2, "unauthorized");
  assert.equal(unauthorized, true);

  // 4. Abort durante lectura (simulando desmontaje durante reconexión/stream)
  let canceled = false;
  const ac3 = new AbortController();
  const res3Promise = consumeAcpFetchStream({
    url: "/api/chat-events?id=c-1",
    headers: {},
    signal: ac3.signal,
    fetchFn: async () =>
      new Response(
        new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode('data: {"type":"title","title":"Uno"}\n\n'));
          },
          cancel() {
            canceled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    onData: () => {
      ac3.abort();
    },
  });
  const res3 = await res3Promise;
  assert.equal(res3, "aborted");
  assert.equal(canceled, true);
});

test("multi-agente UI: estado de Grok con alwaysApprove, reasoning_effort y filtro de agentes de chat locales", () => {
  const localOnly = availableLocalChatAgents([
    { id: "opencode", acpChat: true },
    { id: "grok", acpChat: true },
    { id: "grok", host: "remote-host", acpChat: true },
    { id: "claude", acpChat: false },
  ]);
  assert.deepEqual(localOnly.map((a) => a.id), ["opencode", "grok"]);

  let st = initialChatViewState({ agentId: "grok", agentName: "Grok Build", alwaysApprove: true });
  assert.equal(st.agentId, "grok");
  assert.equal(st.agentName, "Grok Build");
  assert.equal(st.alwaysApprove, true);

  st = reduceChatEvent(st, {
    type: "session",
    agent: "grok",
    alwaysApprove: true,
    name: "Grok Build",
    version: "1.0.112",
    model: "grok-4.7",
    effort: "medium",
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "grok-4.7",
        options: [{ value: "grok-4.7", name: "Grok 4.7" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ],
      },
    ],
  });
  assert.equal(st.agentVersion, "1.0.112");
  assert.equal(st.alwaysApprove, true);
  assert.equal(findEffortConfigOption(st.configOptions)?.id, "reasoning_effort");
});

test("Ronda 2 UI: reconciliación de selector, discrepancia de chat.agent (fallback opencode) y always-approve por pane/SSE", () => {
  // 1. reconcileChatAgentId nunca deja un id obsoleto fuera de availableChatTargets
  assert.equal(
    reconcileChatAgentId("grok", [{ id: "opencode" }, { id: "grok" }], "opencode"),
    "grok",
  );
  assert.equal(
    reconcileChatAgentId("grok", [{ id: "opencode" }], "opencode"),
    "opencode",
  );
  assert.equal(reconcileChatAgentId("grok", [], "opencode"), "");

  // 2. resolveStartedChatAgent: sin `agent` → opencode (y marca mismatch si se pidió grok)
  assert.deepEqual(resolveStartedChatAgent("grok", {}), {
    actualAgent: "opencode",
    alwaysApprove: false,
    mismatch: true,
  });
  assert.deepEqual(resolveStartedChatAgent("grok", { agent: "opencode", alwaysApprove: false }), {
    actualAgent: "opencode",
    alwaysApprove: false,
    mismatch: true,
  });
  assert.deepEqual(resolveStartedChatAgent("grok", { agent: "grok", alwaysApprove: true }), {
    actualAgent: "grok",
    alwaysApprove: true,
    mismatch: false,
  });

  // 3. always-approve sale del pane/evento session, no de la fila
  assert.equal(paneInitialAlwaysApprove({ agent: "opencode" }), false);
  assert.equal(paneInitialAlwaysApprove({}), false);
  assert.equal(paneInitialAlwaysApprove({ agent: "grok" }), true);
  assert.equal(paneInitialAlwaysApprove({ agent: "grok", alwaysApprove: false }), false);
  assert.equal(paneInitialAlwaysApprove({ alwaysApprove: true }), true);

  let st = initialChatViewState({ agentId: "grok", agentName: "Grok CLI", alwaysApprove: true });
  st = reduceChatEvent(st, { type: "session", agent: "opencode", alwaysApprove: false });
  assert.equal(st.agentId, "opencode");
  assert.equal(st.alwaysApprove, false);
});
