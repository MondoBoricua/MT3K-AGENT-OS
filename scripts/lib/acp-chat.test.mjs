import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ACP_CHAT_AGENTS,
  ACP_CHAT_AGENT_IDS,
  ACP_EVENT_LOG_CAP,
  DEFAULT_ACP_CHAT_AGENT,
  checkChatOrigin,
  createAcpChatManager,
  detectAcpChatAgents,
  extractConfigOptions,
  findExecutableAbsBin,
  getAcpChatAgent,
  isAcpPaneId,
  isExecutableAbsPath,
  normalizeConfigOptions,
  readStrictJsonBody,
  resolveAcpChatAgent,
  sanitizeChildEnv,
  stripAcpPrefix,
  translateAcpUpdate,
} from "./acp-chat.mjs";
import { createDevices } from "./devices.mjs";
import { createFileStore } from "./device-store.mjs";

const FAKE_AGENT_SOURCE = String.raw`#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

const MODE = process.env.FAKE_ACP_MODE || 'full';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'fake/model-1',
    options: [
      { value: 'fake/model-1', name: 'Fake Model 1' },
      { value: 'fake/model-2', name: 'Fake Model 2' },
    ],
  },
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'default', name: 'Default' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'mode',
    name: 'Session Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'build',
    options: [
      { value: 'build', name: 'Build' },
      { value: 'plan', name: 'Plan' },
    ],
  },
];
const held = new Map();
let activePromptId = null;
const configLog = [];

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }

  if (m.method === 'initialize') {
    if (MODE === 'slow-init') {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: m.id,
          result: { protocolVersion: 1, agentInfo: { name: 'FakeOpenCode', version: '2.4.5-test' } },
        });
      }, 250);
      return;
    }
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'FakeOpenCode', version: '2.4.5-test' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (m.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: { sessionId: 'ses_fake_001', configOptions },
    });
    return;
  }

  if (m.method === 'session/load') {
    const sid = m.params?.sessionId;
    const emit = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });
    const delay = MODE === 'slow-load' ? 250 : 0;
    setTimeout(() => {
      emit({ sessionUpdate: 'user_message_chunk', messageId: 'u-1', content: { type: 'text', text: 'hola previo' } });
      emit({ sessionUpdate: 'agent_message_chunk', messageId: 'a-1', content: { type: 'text', text: 'respuesta previa' } });
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions } });
    }, delay);
    return;
  }

  if (m.method === 'session/set_config_option') {
    const { configId, value } = m.params || {};
    const delay = MODE === 'slow-config' ? (value === 'plan' ? 120 : 10) : 0;
    setTimeout(() => {
      configLog.push(configId + '=' + value);
      configOptions = configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o));
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions } });
    }, delay);
    return;
  }

  if (m.method === 'session/cancel') {
    if (activePromptId != null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled', usage: {} } });
    }
    return;
  }

  if (m.method === 'session/prompt') {
    const sid = m.params?.sessionId;
    const text = m.params?.prompt?.[0]?.text || '';
    const emit = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });

    if (MODE === 'crash') process.exit(42);
    if (MODE === 'hang') {
      activePromptId = m.id;
      return;
    }
    if (MODE === 'envcheck') {
      const summary = JSON.stringify({
        hasToken: 'MT3K_TOKEN' in process.env,
        hasSecret: 'MT3K_SECRET_TEST' in process.env,
        hasSafe: process.env.SAFE_AGENT_VAR === 'ok-1',
      });
      emit({ sessionUpdate: 'agent_message_chunk', messageId: 'env-1', content: { type: 'text', text: summary } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
      return;
    }
    if (MODE === 'grandchild') {
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      emit({ sessionUpdate: 'agent_message_chunk', messageId: 'gc-1', content: { type: 'text', text: 'GC_PID=' + gc.pid } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
      return;
    }
    if (MODE === 'oversized-line') {
      process.stdout.write('A'.repeat(4096));
      return;
    }
    if (MODE === 'big-tool') {
      emit({
        sessionUpdate: 'tool_call',
        toolCallId: 'big-1',
        title: 'dump',
        kind: 'read',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'X'.repeat(5000) } }],
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
      return;
    }
    if (MODE === 'bad-envelopes') {
      process.stdout.write('null\n[]\n123\n"str"\n{not-json\n');
      emit({ sessionUpdate: 'agent_message_chunk', messageId: 'ok-1', content: { type: 'text', text: 'survived' } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
      return;
    }
    if (MODE === 'empty-perm') {
      const permRpc = 9101;
      held.set(permRpc, { promptId: m.id });
      send({
        jsonrpc: '2.0',
        id: permRpc,
        method: 'session/request_permission',
        params: { sessionId: sid, requestId: 'empty-1', title: 'Sin opciones', options: [] },
      });
      return;
    }
    if (MODE === 'many-perms') {
      for (let i = 1; i <= 5; i++) {
        send({
          jsonrpc: '2.0',
          id: 9200 + i,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            requestId: 'p-' + i,
            title: 'Perm ' + i,
            options: [{ optionId: 'ok', name: 'OK' }],
          },
        });
      }
      activePromptId = m.id;
      return;
    }
    if (MODE === 'burst') {
      for (let i = 0; i < 40; i++) {
        emit({ sessionUpdate: 'agent_message_chunk', messageId: 'burst-1', content: { type: 'text', text: 'x' } });
      }
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
      return;
    }

    emit({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      name: 'shell',
      title: 'shell',
      kind: 'execute',
      status: 'pending',
    });
    emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'in_progress',
      kind: 'execute',
      title: 'date',
      rawInput: { command: 'date' },
    });
    emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'FAKE_OUT\n' } }],
    });
    emit({ sessionUpdate: 'session_info_update', title: 'Título tardío' });
    emit({ sessionUpdate: 'agent_thought_chunk', messageId: 't-1', content: { type: 'text', text: 'razonando...' } });
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'Eco: ' + text } });
    emit({ sessionUpdate: 'usage_update', used: 250, size: 10000 });

    if (MODE === 'permission') {
      const permRpc = 9001;
      held.set(permRpc, { promptId: m.id });
      send({
        jsonrpc: '2.0',
        id: permRpc,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          requestId: 'perm-1',
          title: '¿Ejecutar comando?',
          options: [
            { optionId: 'allow_once', name: 'Permitir una vez', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Rechazar', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: {} } });
    return;
  }

  if (m.id != null && m.result !== undefined && !m.method) {
    const h = held.get(m.id);
    if (h) {
      held.delete(m.id);
      const outcome = m.result?.outcome?.outcome;
      send({
        jsonrpc: '2.0',
        id: h.promptId,
        result: { stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn', usage: {} },
      });
    }
  }
});
`;

let tmpDir;
let fakeAgentPath;
let workCwd;

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-chat-unit-"));
  fakeAgentPath = path.join(tmpDir, "fake-opencode.mjs");
  await fs.writeFile(fakeAgentPath, FAKE_AGENT_SOURCE, "utf8");
  await fs.chmod(fakeAgentPath, 0o755);
  workCwd = path.join(tmpDir, "repo");
  await fs.mkdir(workCwd, { recursive: true });
});

after(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

function makeManager({
  mode = "full",
  dataFile = null,
  maxEventsPerChat = ACP_EVENT_LOG_CAP,
  available = true,
  extraEnv = {},
  log = () => {},
  ...rest
} = {}) {
  return createAcpChatManager({
    findBin: () => (available ? process.execPath : null),
    binArgs: [fakeAgentPath],
    getEnv: async () => sanitizeChildEnv({ ...process.env, ...extraEnv, FAKE_ACP_MODE: mode }),
    dataFile,
    maxEventsPerChat,
    killGraceMs: 120,
    tildify: (p) => p,
    log,
    ...rest,
  });
}

function collectFrames(mgr, chatId, extraOpts = {}) {
  const events = [];
  let closed = false;
  const unsubscribe = mgr.subscribe(chatId, {
    write: (chunk) => {
      for (const block of String(chunk).split("\n\n")) {
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (line) events.push(JSON.parse(line.slice(6)));
      }
      return true;
    },
    end: () => {
      closed = true;
    },
    ...extraOpts,
  });
  return { events, isClosed: () => closed, unsubscribe };
}

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("helpers de prefijo y normalización de configOptions", () => {
  assert.equal(isAcpPaneId("acp:c-1234"), true);
  assert.equal(isAcpPaneId("acp:"), false);
  assert.equal(isAcpPaneId("hc:t1"), false);
  assert.equal(stripAcpPrefix("acp:c-1234"), "c-1234");
  const norm = normalizeConfigOptions([
    { id: "mode", name: "Mode", currentValue: "build", options: [{ value: "build", name: "Build" }] },
  ]);
  assert.equal(norm.length, 1);
  assert.equal(norm[0].options[0].value, "build");
});

test("readStrictJsonBody: 413 único con varios chunks, MIME exacto, cuerpo vacío y JSON malformado", async () => {
  const callReader = (headers, chunks, maxBytes = 10) => {
    const req = new EventEmitter();
    req.headers = headers;
    req.resume = () => {};
    const sent = [];
    const send = (_res, code, body) => sent.push({ code, body });
    const p = readStrictJsonBody(req, {}, { maxBytes, send });
    queueMicrotask(() => {
      for (const c of chunks) req.emit("data", Buffer.from(c));
      req.emit("end");
    });
    return p.then((val) => ({ val, sent }));
  };

  // Oversized across several chunks → EXACTLY ONE 413
  const over = await callReader({ "content-type": "application/json" }, ["123456", "789012", "345678"], 10);
  assert.equal(over.val, null);
  assert.equal(over.sent.length, 1);
  assert.equal(over.sent[0].code, 413);

  // Wrong MIME (application/json-extra) → 415
  const extraMime = await callReader({ "content-type": "application/json-extra" }, ['{"a":1}'], 100);
  assert.equal(extraMime.val, null);
  assert.equal(extraMime.sent.length, 1);
  assert.equal(extraMime.sent[0].code, 415);

  // Valid MIME with charset → ok
  const withCharset = await callReader({ "content-type": "application/json; charset=utf-8" }, ['{"a":1}'], 100);
  assert.deepEqual(withCharset.val, { a: 1 });
  assert.equal(withCharset.sent.length, 0);

  // Empty body → 400
  const empty = await callReader({ "content-type": "application/json" }, ["   "], 100);
  assert.equal(empty.val, null);
  assert.equal(empty.sent.length, 1);
  assert.equal(empty.sent[0].code, 400);

  // Malformed JSON → 400
  const bad = await callReader({ "content-type": "application/json" }, ["["], 100);
  assert.equal(bad.val, null);
  assert.equal(bad.sent.length, 1);
  assert.equal(bad.sent[0].code, 400);

  // Error event after oversize does not double-respond
  const reqErr = new EventEmitter();
  reqErr.headers = { "content-type": "application/json" };
  reqErr.resume = () => {};
  const errSent = [];
  const pErr = readStrictJsonBody(reqErr, {}, { maxBytes: 4, send: (_r, code, body) => errSent.push({ code, body }) });
  reqErr.emit("data", Buffer.from("12345"));
  reqErr.emit("error", new Error("boom"));
  reqErr.emit("end");
  assert.equal(await pErr, null);
  assert.equal(errSent.length, 1);
  assert.equal(errSent[0].code, 413);
});

test("checkChatOrigin: permite sin Origin y mismo origen exacto; rechaza otro host o esquema", () => {
  const runCheck = (headers, encrypted = false) => {
    const sent = [];
    const ok = checkChatOrigin({ headers, socket: { encrypted } }, {}, (_r, code, body) => sent.push({ code, body }));
    return { ok, sent };
  };
  assert.equal(runCheck({ host: "localhost:4299" }).ok, true);
  assert.equal(runCheck({ host: "localhost:4299", origin: "http://localhost:4299" }).ok, true);
  assert.equal(runCheck({ host: "localhost:4299", origin: "http://evil.example" }).sent[0].code, 403);
  assert.equal(runCheck({ host: "localhost:4299", origin: "https://localhost:4299" }, false).sent[0].code, 403);
});

test("sanitizeChildEnv elimina todas las variables MT3K_* y el hijo nunca las hereda", async () => {
  const cleaned = sanitizeChildEnv({ MT3K_TOKEN: "secret", mt3k_trust_cidr: "10.0.0.0/24", SAFE_AGENT_VAR: "ok-1" }, "/usr/bin");
  assert.equal("MT3K_TOKEN" in cleaned, false);
  assert.equal("mt3k_trust_cidr" in cleaned, false);
  assert.equal(cleaned.SAFE_AGENT_VAR, "ok-1");
  assert.equal(cleaned.PATH, "/usr/bin");

  const mgr = makeManager({
    mode: "envcheck",
    extraEnv: { MT3K_TOKEN: "SUPER_SECRET_TOKEN", MT3K_SECRET_TEST: "HIDDEN", SAFE_AGENT_VAR: "ok-1" },
  });
  try {
    const started = await mgr.start({ cwd: workCwd });
    const sub = collectFrames(mgr, started.id);
    await mgr.prompt(started.id, "check");
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));
    const msg = sub.events.filter((e) => e.type === "message-delta").map((m) => m.text).join("");
    assert.deepEqual(JSON.parse(msg), { hasToken: false, hasSecret: false, hasSafe: true });
    sub.unsubscribe();
  } finally {
    mgr.closeAll();
  }
});

test("start, prompt, merge de tool_call_update, logs sin texto de usuario y applyTo", async () => {
  const dataFile = path.join(tmpDir, "chats-1.json");
  const logs = [];
  const mgr = makeManager({ mode: "full", dataFile, log: (l) => logs.push(l) });
  try {
    const started = await mgr.start({ cwd: workCwd });
    assert.ok(started.id.startsWith("c-"));
    assert.equal(started.paneId, `acp:${started.id}`);
    assert.equal(started.status, "idle");

    const sub = collectFrames(mgr, started.id);
    const secretPrompt = "SECRETO_USUARIO_NO_LOGUEAR";
    await mgr.prompt(started.id, secretPrompt);
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));

    // Ninguna línea de log debe contener el texto del usuario; solo id y tamaño en bytes
    assert.equal(logs.some((l) => l.includes(secretPrompt)), false);
    assert.ok(logs.some((l) => l.includes(`acp-prompt · ${started.id} · ${Buffer.byteLength(secretPrompt)}B`)));

    const toolEvents = sub.events.filter((e) => e.type === "tool" && e.id === "tool-1");
    const lastTool = toolEvents[toolEvents.length - 1];
    assert.equal(lastTool.status, "completed");
    assert.equal(lastTool.title, "date");
    assert.equal(lastTool.kind, "execute");
    assert.equal(lastTool.command, "date");
    assert.equal(lastTool.output, "FAKE_OUT\n");

    const rows = mgr.applyTo([
      { id: "claude", name: "Claude", online: true, running: false, panes: [] },
      { id: "opencode", name: "OpenCode", online: true, running: false, panes: [] },
    ]);
    assert.equal(rows[0].panes.length, 0);
    assert.equal(rows[1].acpChat, true);
    assert.equal(rows[1].panes[0].statusSource, "acp");

    const persistedRaw = await fs.readFile(dataFile, "utf8");
    assert.equal(persistedRaw.includes(secretPrompt), false);
    sub.unsubscribe();
  } finally {
    mgr.closeAll();
  }
});

test("permiso: bloqueado sin auto-aprobar, rechaza opciones inválidas/vacías y permiso obsoleto tras resume → 409", async () => {
  const dataFile = path.join(tmpDir, "chats-perm.json");
  const mgr = makeManager({ mode: "permission", dataFile });
  try {
    const started = await mgr.start({ cwd: workCwd });
    const sub = collectFrames(mgr, started.id);
    await mgr.prompt(started.id, "necesita permiso");
    await waitFor(() => sub.events.some((e) => e.type === "ask"));
    const ask1 = sub.events.find((e) => e.type === "ask");
    assert.ok(ask1.id.startsWith(`${started.id}-g`));

    assert.equal(mgr.get(started.id).status, "blocked");
    assert.throws(() => mgr.answerPermission(started.id, ask1.id, "invented"), (e) => e.status === 400);

    // Simular cierre del hijo y reanudación: id desconocido → 404
    mgr.closeAll();
    const mgr2 = makeManager({ mode: "full", dataFile });
    try {
      await mgr2.resume(started.id);
      assert.throws(() => mgr2.answerPermission(started.id, "perm-unknown", "allow_once"), (e) => e.status === 404);
      // Id público antiguo perteneciente a este chat sigue dando 409 tras reinicio
      assert.throws(() => mgr2.answerPermission(started.id, ask1.id, "allow_once"), (e) => e.status === 409);
    } finally {
      mgr2.closeAll();
    }
    sub.unsubscribe();
  } finally {
    mgr.closeAll();
  }

  // Secuencia exacta del revisor (Item A):
  // request 1 (rpcId=9001, requestId="perm-1") → hijo sale → resume → nuevo hijo reutiliza MISMO rpcId=9001 y opción →
  // responder con el id viejo devuelve 409 y el permiso nuevo sigue abierto hasta responder con el id nuevo.
  const mgrReuse = makeManager({ mode: "permission" });
  try {
    const s = await mgrReuse.start({ cwd: workCwd });
    const sub1 = collectFrames(mgrReuse, s.id);
    await mgrReuse.prompt(s.id, "pide 1");
    await waitFor(() => sub1.events.some((e) => e.type === "ask"));
    const oldAsk = sub1.events.find((e) => e.type === "ask");
    sub1.unsubscribe();

    // Hijo 1 muere y se reanuda con hijo 2
    mgrReuse.closeAll();
    await mgrReuse.resume(s.id);
    const sub2 = collectFrames(mgrReuse, s.id);
    await mgrReuse.prompt(s.id, "pide 2");
    await waitFor(() => sub2.events.some((e) => e.type === "ask"));
    const newAsk = sub2.events.find((e) => e.type === "ask");
    assert.notEqual(newAsk.id, oldAsk.id);

    // Responder con el id viejo debe devolver 409 y dejar abierto el nuevo permiso
    assert.throws(() => mgrReuse.answerPermission(s.id, oldAsk.id, "allow_once"), (e) => e.status === 409);
    assert.equal(mgrReuse.get(s.id).status, "blocked");

    // Responder con el id nuevo cierra el turno y repetirlo devuelve 409
    assert.deepEqual(mgrReuse.answerPermission(s.id, newAsk.id, "allow_once"), { ok: true });
    await waitFor(() => sub2.events.some((e) => e.type === "turn" && e.state === "ended"));
    assert.throws(() => mgrReuse.answerPermission(s.id, newAsk.id, "allow_once"), (e) => e.status === 409);
    sub2.unsubscribe();
  } finally {
    mgrReuse.closeAll();
  }

  // Lista de opciones vacía → rechaza cualquier optionId con 400
  const mgrEmpty = makeManager({ mode: "empty-perm" });
  try {
    const s = await mgrEmpty.start({ cwd: workCwd });
    const sub = collectFrames(mgrEmpty, s.id);
    await mgrEmpty.prompt(s.id, "empty");
    await waitFor(() => sub.events.some((e) => e.type === "ask"));
    const emptyAsk = sub.events.find((e) => e.type === "ask");
    assert.throws(() => mgrEmpty.answerPermission(s.id, emptyAsk.id, "anything"), (e) => e.status === 400);
    sub.unsubscribe();
  } finally {
    mgrEmpty.closeAll();
  }
});

test("ciclo de vida: prompt durante load → 409; close durante start y resume no deja hijos ni filas; resume concurrente comparte promesa", async () => {
  // 1. close durante start (getEnv retenido)
  let releaseEnv;
  let spawnCount = 0;
  const mgrStartClose = createAcpChatManager({
    findBin: () => process.execPath,
    binArgs: [fakeAgentPath],
    idGenerator: () => "c-during-start",
    getEnv: () => new Promise((r) => { releaseEnv = () => r(sanitizeChildEnv({ ...process.env, FAKE_ACP_MODE: "full" })); }),
    spawnFn: (...args) => {
      spawnCount += 1;
      return spawn(...args);
    },
  });
  const startP = mgrStartClose.start({ cwd: workCwd });
  await waitFor(() => typeof releaseEnv === "function");
  assert.equal(mgrStartClose.list().length, 0);
  assert.equal(mgrStartClose.close("c-during-start"), true);
  releaseEnv();
  await assert.rejects(() => startP, (e) => e.status === 409);
  assert.equal(spawnCount, 0);
  assert.equal(mgrStartClose.list().length, 0);

  // 2. close durante initialize (hijo ya spawneado → debe morir y no quedar listado)
  const spawnedPids = [];
  const mgrInitClose = createAcpChatManager({
    findBin: () => process.execPath,
    binArgs: [fakeAgentPath],
    idGenerator: () => "c-during-init",
    getEnv: async () => sanitizeChildEnv({ ...process.env, FAKE_ACP_MODE: "slow-init" }),
    spawnFn: (...args) => {
      const ch = spawn(...args);
      spawnedPids.push(ch.pid);
      return ch;
    },
  });
  const initP = mgrInitClose.start({ cwd: workCwd });
  await waitFor(() => spawnedPids.length === 1);
  assert.equal(mgrInitClose.close("c-during-init"), true);
  await assert.rejects(() => initP);
  await waitFor(() => !isPidAlive(spawnedPids[0]), 2000);
  assert.equal(mgrInitClose.list().length, 0);

  // 3. prompt/config durante load → 409, resume concurrente comparte promesa, y close durante load limpia todo
  const dataFile = path.join(tmpDir, "chats-load-race.json");
  const m1 = makeManager({ mode: "full", dataFile });
  const created = await m1.start({ cwd: workCwd });
  m1.closeAll();

  let loadSpawns = 0;
  const loadPids = [];
  const m2 = createAcpChatManager({
    findBin: () => process.execPath,
    binArgs: [fakeAgentPath],
    dataFile,
    getEnv: async () => sanitizeChildEnv({ ...process.env, FAKE_ACP_MODE: "slow-load" }),
    spawnFn: (...args) => {
      loadSpawns += 1;
      const ch = spawn(...args);
      loadPids.push(ch.pid);
      return ch;
    },
  });
  try {
    const r1 = m2.resume(created.id);
    const r2 = m2.resume(created.id);
    assert.equal(r1, r2);
    await waitFor(() => loadSpawns === 1);
    await assert.rejects(() => m2.prompt(created.id, "antes de tiempo"), (e) => e.status === 409);
    await assert.rejects(() => m2.setConfig(created.id, "mode", "plan"), (e) => e.status === 409);
    await r1;
    assert.equal(loadSpawns, 1);
    assert.equal(m2.get(created.id).phase, "ready");
  } finally {
    m2.closeAll();
  }

  // 4. close durante resume con getEnv retenido → sin hijo ni chat listado
  let releaseResumeEnv;
  let closeResumeSpawns = 0;
  const m3 = createAcpChatManager({
    findBin: () => process.execPath,
    binArgs: [fakeAgentPath],
    dataFile,
    getEnv: () => new Promise((r) => { releaseResumeEnv = () => r(sanitizeChildEnv({ ...process.env, FAKE_ACP_MODE: "full" })); }),
    spawnFn: (...args) => {
      closeResumeSpawns += 1;
      return spawn(...args);
    },
  });
  const resP = m3.resume(created.id);
  await waitFor(() => typeof releaseResumeEnv === "function");
  assert.equal(m3.close(created.id), true);
  releaseResumeEnv();
  await assert.rejects(() => resP, (e) => e.status === 409);
  assert.equal(closeResumeSpawns, 0);
  assert.equal(m3.list().length, 0);
});

test("límites de recursos: maxLiveChats 429, línea excesiva, salida de tool truncada, tope permisos, SSE lento y config serializada", async () => {
  // maxLiveChats → 429
  const mgrCap = makeManager({ mode: "full", maxLiveChats: 1 });
  try {
    await mgrCap.start({ cwd: workCwd });
    await assert.rejects(() => mgrCap.start({ cwd: workCwd }), (e) => e.status === 429);
  } finally {
    mgrCap.closeAll();
  }

  // Línea excesiva (> maxLineBytes) termina solo ese chat con error
  const mgrLine = makeManager({ mode: "oversized-line", maxLineBytes: 2048 });
  try {
    const s = await mgrLine.start({ cwd: workCwd });
    const sub = collectFrames(mgrLine, s.id);
    await mgrLine.prompt(s.id, "overflow");
    await waitFor(() => sub.events.some((e) => e.type === "agent-exit"));
    assert.ok(sub.events.some((e) => e.type === "turn" && e.state === "failed" && e.message.includes("límite de línea")));
    assert.equal(mgrLine.get(s.id).status, "done");
    sub.unsubscribe();
  } finally {
    mgrLine.closeAll();
  }

  // Salida de tool truncada con marcador
  const mgrTool = makeManager({ mode: "big-tool", maxToolOutputBytes: 200 });
  try {
    const s = await mgrTool.start({ cwd: workCwd });
    const sub = collectFrames(mgrTool, s.id);
    await mgrTool.prompt(s.id, "big");
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));
    const tool = sub.events.find((e) => e.type === "tool" && e.id === "big-1");
    assert.ok(tool.output.includes("salida truncada"));
    assert.ok(Buffer.byteLength(tool.output, "utf8") <= 220);
    sub.unsubscribe();
  } finally {
    mgrTool.closeAll();
  }

  // Tope de permisos abiertos falla cerrado
  const mgrPerms = makeManager({ mode: "many-perms", maxOpenPermissions: 2 });
  try {
    const s = await mgrPerms.start({ cwd: workCwd });
    const sub = collectFrames(mgrPerms, s.id);
    await mgrPerms.prompt(s.id, "spam");
    await waitFor(() => sub.events.filter((e) => e.type === "ask").length === 2);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sub.events.filter((e) => e.type === "ask").length, 2);
    sub.unsubscribe();
  } finally {
    mgrPerms.closeAll();
  }

  // Suscriptor SSE lento es expulsado
  const mgrSlow = makeManager({ mode: "full" });
  try {
    const s = await mgrSlow.start({ cwd: workCwd });
    let slow = false;
    const sub = collectFrames(mgrSlow, s.id, { isSlow: () => slow });
    slow = true;
    await mgrSlow.prompt(s.id, "trigger");
    await waitFor(() => sub.isClosed());
    assert.equal(sub.isClosed(), true);
  } finally {
    mgrSlow.closeAll();
  }

  // setConfig rechaza valor no anunciado y serializa llamadas concurrentes
  const mgrCfg = makeManager({ mode: "slow-config" });
  try {
    const s = await mgrCfg.start({ cwd: workCwd });
    await assert.rejects(() => mgrCfg.setConfig(s.id, "mode", "desconocido"), (e) => e.status === 400);
    const p1 = mgrCfg.setConfig(s.id, "mode", "plan");
    const p2 = mgrCfg.setConfig(s.id, "mode", "build");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.mode, "plan");
    assert.equal(r2.mode, "build");
    assert.equal(mgrCfg.get(s.id).mode, "build");
  } finally {
    mgrCfg.closeAll();
  }
});

test("limpieza de grupo de procesos mata procesos nietos al cerrar y en closeAll", async () => {
  if (process.platform === "win32") return;
  const mgr = makeManager({ mode: "grandchild" });
  try {
    const s = await mgr.start({ cwd: workCwd });
    const sub = collectFrames(mgr, s.id);
    await mgr.prompt(s.id, "spawn grandchild");
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));
    const msg = sub.events.filter((e) => e.type === "message-delta").map((m) => m.text).join("");
    const gcPid = Number(msg.replace("GC_PID=", "").trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    assert.equal(isPidAlive(gcPid), true);

    mgr.closeAll();
    await waitFor(() => !isPidAlive(gcPid), 2000);
    assert.equal(isPidAlive(gcPid), false);
    sub.unsubscribe();
  } finally {
    mgr.closeAll();
  }
});

test("sobres JSON-RPC inválidos y fallo de transporte en stdin solo terminan ese chat", async () => {
  // Sobres inválidos ignorados sin romper el chat
  const mgrEnv = makeManager({ mode: "bad-envelopes" });
  try {
    const s = await mgrEnv.start({ cwd: workCwd });
    const sub = collectFrames(mgrEnv, s.id);
    await mgrEnv.prompt(s.id, "go");
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));
    assert.ok(sub.events.some((e) => e.type === "message-delta" && e.text === "survived"));
    sub.unsubscribe();
  } finally {
    mgrEnv.closeAll();
  }

  // Error asíncrono en stdin termina solo el chat afectado sin excepción no capturada
  let fakeChild;
  const mgrStream = createAcpChatManager({
    findBin: () => "/bin/fake",
    getEnv: async () => ({}),
    spawnFn: () => {
      const ch = new EventEmitter();
      ch.pid = 0;
      ch.stdin = new PassThrough();
      ch.stdout = new PassThrough();
      ch.stderr = new PassThrough();
      ch.kill = () => {};
      ch.stdin.on("data", (buf) => {
        for (const line of buf.toString("utf8").split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "F", version: "1" } } }) + "\n");
          } else if (m.method === "session/new") {
            ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: [] } }) + "\n");
          }
        }
      });
      fakeChild = ch;
      return ch;
    },
  });
  const started = await mgrStream.start({ cwd: workCwd });
  const sub = collectFrames(mgrStream, started.id);
  fakeChild.stdin.emit("error", new Error("EPIPE simulated"));
  await waitFor(() => sub.events.some((e) => e.type === "agent-exit"));
  assert.equal(mgrStream.get(started.id).status, "done");
  sub.unsubscribe();
});

test("revocación de dispositivo emparejado corta el stream SSE /api/chat-events", async () => {
  const devFile = path.join(tmpDir, "devices-revoke.json");
  const devices = createDevices({ store: createFileStore(devFile) });
  const offer = devices.createPairing({ scopes: ["read"], label: "phone" });
  const { deviceId } = devices.redeem(offer.code, "phone", "127.0.0.1");

  const deviceStreams = new Map();
  devices.onRevoked((id) => {
    for (const res of deviceStreams.get(id) ?? []) res.destroy();
  });

  const mgr = makeManager({ mode: "full" });
  try {
    const started = await mgr.start({ cwd: workCwd });
    let destroyed = false;
    let cleanupCalled = false;
    const fakeRes = new EventEmitter();
    fakeRes.destroy = () => {
      destroyed = true;
      fakeRes.emit("close");
    };
    const open = new Set([fakeRes]);
    deviceStreams.set(deviceId, open);
    fakeRes.once("close", () => open.delete(fakeRes));

    mgr.subscribe(started.id, {
      write: () => !destroyed,
      end: () => {},
      onClose: (cb) => fakeRes.once("close", () => { cleanupCalled = true; cb(); }),
    });

    devices.revoke(deviceId);
    assert.equal(destroyed, true);
    assert.equal(cleanupCalled, true);
    assert.equal(open.size, 0);
  } finally {
    mgr.closeAll();
  }
});

test("tope del historial entrega snapshot autoritativo con turnInProgress al final del replay", async () => {
  const mgr = makeManager({ mode: "burst", maxEventsPerChat: 10 });
  try {
    const started = await mgr.start({ cwd: workCwd });
    await mgr.prompt(started.id, "ráfaga");
    await waitFor(() => mgr.get(started.id).status === "idle");

    const late = collectFrames(mgr, started.id);
    assert.equal(late.events[0].type, "session");
    const lastEv = late.events[late.events.length - 1];
    assert.equal(lastEv.type, "session");
    assert.equal(lastEv.turnInProgress, false);
    late.unsubscribe();
  } finally {
    mgr.closeAll();
  }
});

test("traduce eventos reales del spike (merge tool_call + thought + message + usage + title)", () => {
  const emitted = [];
  const toolState = new Map();
  const ctx = {
    toolState,
    setTitle: () => {},
    setUsage: () => {},
    applyConfigOptions: () => {},
    applySingleConfigValue: () => {},
    buildSessionEvent: () => ({ type: "session" }),
    fallbackMessageId: () => "turn-1",
  };
  const spikeUpdates = [
    { sessionUpdate: "session_info_update", title: "Run the date command" },
    { sessionUpdate: "tool_call", toolCallId: "call_1", name: "shell", title: "shell", kind: "execute", status: "pending", rawInput: { cwd: "/tmp" } },
    { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "in_progress", kind: "execute", title: "date", rawInput: { command: "date", cwd: "/tmp" } },
    { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Sun Dec 13 17:08:05 AST 2026\n" } }] },
    { sessionUpdate: "agent_thought_chunk", messageId: "m1:reasoning:0", content: { type: "text", text: "Simple task" } },
    { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "It printed `Sun Dec 13 17:08:05 AST 2026`" } },
    { sessionUpdate: "usage_update", used: 24024, size: 1000000 },
  ];
  for (const u of spikeUpdates) translateAcpUpdate(u, ctx, (e) => emitted.push(e));
  const finalTool = emitted.filter((e) => e.type === "tool").pop();
  assert.equal(finalTool.title, "date");
  assert.equal(finalTool.kind, "execute");
  assert.equal(finalTool.command, "date");
  assert.equal(finalTool.status, "completed");
  assert.equal(finalTool.output, "Sun Dec 13 17:08:05 AST 2026\n");
});

test("sin opencode instalado responde limpio (400) y reporta acpChat=false", async () => {
  const mgr = makeManager({ available: false });
  assert.equal(mgr.isAvailable(), false);
  await assert.rejects(() => mgr.start({ cwd: workCwd }), (err) => err.status === 400);
  const rows = mgr.applyTo([{ id: "opencode", name: "OpenCode", online: false, running: false, panes: [] }]);
  assert.equal(rows[0].acpChat, false);
});

// Helper para simular un agente en memoria con RPCs diferibles y control de EOF/señales
function makeMockSpawnHarness() {
  const children = [];
  let nextPid = 900000;
  let holdConfig = false;
  let rejectConfig = false;
  let holdPrompt = false;
  const heldConfigs = [];
  const sentMethods = [];

  const spawnFn = () => {
    const ch = new EventEmitter();
    ch.pid = ++nextPid;
    ch.exitCode = null;
    ch.signalCode = null;
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.received = [];
    ch.kill = () => {};
    const send = (obj) => ch.stdout.write(JSON.stringify(obj) + "\n");
    ch.stdin.on("data", (buf) => {
      for (const line of buf.toString("utf8").split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        ch.received.push(m);
        if (m.method) sentMethods.push(m.method);
        if (m.method === "initialize") {
          send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "Mock", version: "1" } } });
        } else if (m.method === "session/new" || m.method === "session/load") {
          send({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "ses_mock",
              configOptions: [
                { id: "mode", name: "Mode", currentValue: "build", options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] },
              ],
            },
          });
        } else if (m.method === "session/set_config_option") {
          const finish = () => {
            if (rejectConfig) {
              send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "config rejected" } });
            } else {
              send({
                jsonrpc: "2.0",
                id: m.id,
                result: {
                  configOptions: [
                    { id: "mode", name: "Mode", currentValue: m.params.value, options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] },
                  ],
                },
              });
            }
          };
          if (holdConfig) heldConfigs.push(finish);
          else finish();
        } else if (m.method === "session/prompt") {
          if (!holdPrompt) {
            send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: {} } });
          }
        }
      }
    });
    children.push(ch);
    return ch;
  };

  return {
    spawnFn,
    children,
    sentMethods,
    heldConfigs,
    setHoldConfig: (v) => { holdConfig = v; },
    setRejectConfig: (v) => { rejectConfig = v; },
    setHoldPrompt: (v) => { holdPrompt = v; },
  };
}

test("Item B: solapamiento prompt vs config (diferido y rechazado) y config durante turno → 409", async () => {
  const h = makeMockSpawnHarness();
  const mgr = createAcpChatManager({
    findBin: () => "/bin/mock",
    getEnv: async () => ({}),
    spawnFn: h.spawnFn,
    killFn: () => {},
  });
  const s = await mgr.start({ cwd: workCwd });

  // 1. Config diferido bloquea prompt con 409 hasta resolver
  h.setHoldConfig(true);
  const cfgOk = mgr.setConfig(s.id, "mode", "plan");
  await waitFor(() => h.heldConfigs.length === 1);
  await assert.rejects(() => mgr.prompt(s.id, "hola"), (e) => e.status === 409);
  h.heldConfigs.shift()();
  await cfgOk;
  assert.equal(mgr.get(s.id).mode, "plan");

  // 2. Config rechazado bloquea prompt con 409 y libera al fallar
  h.setRejectConfig(true);
  const cfgFail = mgr.setConfig(s.id, "mode", "build");
  await waitFor(() => h.heldConfigs.length === 1);
  await assert.rejects(() => mgr.prompt(s.id, "durante rechazo"), (e) => e.status === 409);
  h.heldConfigs.shift()();
  await assert.rejects(() => cfgFail, /config rejected/);
  // Tras el rechazo, el chat vuelve a aceptar prompt
  h.setHoldConfig(false);
  h.setRejectConfig(false);
  h.setHoldPrompt(true);
  const p = await mgr.prompt(s.id, "ahora sí");
  assert.equal(p.ok, true);

  // 3. Config durante turno activo → 409
  await assert.rejects(() => mgr.setConfig(s.id, "mode", "build"), (e) => e.status === 409);
  mgr.closeAll();
});

test("Item C: registro de grupos de procesos pendientes recibe SIGKILL en closeAll tras exit → resume → close", async () => {
  if (process.platform === "win32") return;
  const h = makeMockSpawnHarness();
  const signals = [];
  const aliveGroups = new Set();
  const killFn = (pid, sig) => {
    const pgid = Math.abs(pid);
    if (sig === 0) {
      if (!aliveGroups.has(pgid)) {
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      return;
    }
    signals.push([pid, sig]);
    if (sig === "SIGKILL") aliveGroups.delete(pgid);
  };

  const mgr = createAcpChatManager({
    findBin: () => "/bin/mock",
    getEnv: async () => ({}),
    spawnFn: () => {
      const ch = h.spawnFn();
      aliveGroups.add(ch.pid);
      return ch;
    },
    killFn,
    killGraceMs: 5000,
  });

  const s = await mgr.start({ cwd: workCwd });
  const pgid1 = h.children[0].pid;
  // Líder 1 sale pero el grupo (descendiente) sigue vivo
  h.children[0].emit("exit", 0, null);
  await mgr.resume(s.id);
  const pgid2 = h.children[1].pid;
  mgr.close(s.id);
  // Apagado inmediato durante el periodo de gracia: ambos grupos deben recibir SIGKILL síncrono
  mgr.closeAll();

  assert.ok(signals.some(([p, sig]) => p === -pgid1 && sig === "SIGTERM"));
  assert.ok(signals.some(([p, sig]) => p === -pgid2 && sig === "SIGTERM"));
  assert.ok(signals.some(([p, sig]) => p === -pgid1 && sig === "SIGKILL"));
  assert.ok(signals.some(([p, sig]) => p === -pgid2 && sig === "SIGKILL"));
});

test("Item D: EOF definitivo en stdout con líder vivo termina el chat y rechaza RPC pendiente (idempotente)", async () => {
  const h = makeMockSpawnHarness();
  const signals = [];
  const mgr = createAcpChatManager({
    findBin: () => "/bin/mock",
    getEnv: async () => ({}),
    spawnFn: h.spawnFn,
    killFn: (pid, sig) => {
      if (sig === 0) { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; }
      signals.push([pid, sig]);
    },
  });
  const s = await mgr.start({ cwd: workCwd });
  const sub = collectFrames(mgr, s.id);
  h.setHoldPrompt(true);
  await mgr.prompt(s.id, "en vuelo");
  assert.equal(mgr.get(s.id).status, "working");

  // EOF definitivo en stdout sin exit del proceso líder
  h.children[0].stdout.end();
  await waitFor(() => sub.events.some((e) => e.type === "agent-exit"));
  assert.equal(mgr.get(s.id).status, "done");
  assert.equal(mgr.get(s.id).phase, "ended");
  assert.ok(sub.events.some((e) => e.type === "turn" && e.state === "failed" && e.message.includes("EOF")));
  assert.ok(signals.some(([p, sig]) => p === -h.children[0].pid && sig === "SIGTERM"));

  // Exit posterior es idempotente (no emite segundo agent-exit)
  const exitsBefore = sub.events.filter((e) => e.type === "agent-exit").length;
  h.children[0].emit("exit", 1, null);
  assert.equal(sub.events.filter((e) => e.type === "agent-exit").length, exitsBefore);
  sub.unsubscribe();
  mgr.closeAll();
});

test("Item G: tope de cola de config (429), presupuesto de bytes de historial, poda al terminar y set acotado de permisos expirados", async () => {
  const h = makeMockSpawnHarness();
  const mgr = createAcpChatManager({
    findBin: () => "/bin/mock",
    getEnv: async () => ({}),
    spawnFn: h.spawnFn,
    killFn: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },
    maxPendingConfigs: 2,
    maxHistoryBytes: 600,
    endedHistoryTail: 3,
    maxExpiredPermissions: 2,
  });
  const s = await mgr.start({ cwd: workCwd });

  // Cola de config acotada → 3.er cambio devuelve 429 inmediatamente
  h.setHoldConfig(true);
  const c1 = mgr.setConfig(s.id, "mode", "plan");
  const c2 = mgr.setConfig(s.id, "mode", "build");
  await assert.rejects(() => mgr.setConfig(s.id, "mode", "plan"), (e) => e.status === 429);
  while (h.heldConfigs.length) h.heldConfigs.shift()();
  await c1;
  await waitFor(() => h.heldConfigs.length === 1);
  h.heldConfigs.shift()();
  await c2;
  h.setHoldConfig(false);

  // Presupuesto de bytes en historial expulsa eventos antiguos aunque haya pocos
  for (let i = 0; i < 6; i++) {
    h.children[0].stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ses_mock",
          update: { sessionUpdate: "agent_message_chunk", messageId: `m-${i}`, content: { type: "text", text: "Z".repeat(180) } },
        },
      }) + "\n",
    );
  }
  await new Promise((r) => setTimeout(r, 40));
  const late = collectFrames(mgr, s.id);
  const replayedMsgs = late.events.filter((e) => e.type === "message-delta");
  assert.ok(replayedMsgs.length < 6, `esperaba recorte por bytes, obtuvo ${replayedMsgs.length}`);
  late.unsubscribe();

  // Set acotado de permisos expirados: aunque expiren 4 > maxExpiredPermissions=2, TODOS los ids viejos devuelven 409
  const emittedIds = [];
  const subP = collectFrames(mgr, s.id);
  for (let i = 1; i <= 4; i++) {
    h.children[0].stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7000 + i,
        method: "session/request_permission",
        params: { sessionId: "ses_mock", title: `P${i}`, options: [{ optionId: "ok", name: "OK" }] },
      }) + "\n",
    );
  }
  await waitFor(() => subP.events.filter((e) => e.type === "ask").length === 4);
  for (const ev of subP.events.filter((e) => e.type === "ask")) emittedIds.push(ev.id);
  for (const id of emittedIds) mgr.answerPermission(s.id, id, "ok");
  for (const id of emittedIds) {
    assert.throws(() => mgr.answerPermission(s.id, id, "ok"), (e) => e.status === 409);
  }
  subP.unsubscribe();

  // Al terminar, poda la cola pesada del historial
  h.children[0].emit("exit", 0, null);
  const afterEnd = collectFrames(mgr, s.id);
  const nonSessionAfterEnd = afterEnd.events.filter((e) => e.type !== "session");
  assert.ok(nonSessionAfterEnd.length <= 4);
  afterEnd.unsubscribe();
  mgr.closeAll();
});

test("Round 4 (Item A): ids públicos de permiso no se repiten entre reinicios del gestor (dos instancias sobre el mismo JSON)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-r4-"));
  const dataFile = path.join(dir, "acp-chats.json");
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acp-r4-cwd-"));
  const h1 = makeMockSpawnHarness();
  const mgr1 = createAcpChatManager({
    findBin: () => "/fake/opencode",
    getEnv: async () => ({ PATH: process.env.PATH || "/usr/bin:/bin" }),
    spawnFn: h1.spawnFn,
    killFn: () => {},
    dataFile,
    log: () => {},
  });

  const started = await mgr1.start({ cwd });
  const sub1 = collectFrames(mgr1, started.id);
  h1.children[0].stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "ses_mock",
        title: "primera",
        options: [{ optionId: "reject", name: "Rechazar" }],
      },
    }) + "\n",
  );
  await waitFor(() => sub1.events.some((e) => e.type === "ask" && e.title === "primera"));
  const oldId = sub1.events.find((e) => e.type === "ask" && e.title === "primera").id;
  assert.ok(oldId.startsWith(`${started.id}-g`));
  sub1.unsubscribe();
  mgr1.closeAll();

  const h2 = makeMockSpawnHarness();
  const mgr2 = createAcpChatManager({
    findBin: () => "/fake/opencode",
    getEnv: async () => ({ PATH: process.env.PATH || "/usr/bin:/bin" }),
    spawnFn: h2.spawnFn,
    killFn: () => {},
    dataFile,
    log: () => {},
  });

  await mgr2.resume(started.id);
  const sub2 = collectFrames(mgr2, started.id);
  h2.children[0].stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "session/request_permission",
      params: {
        sessionId: "ses_mock",
        title: "segunda",
        options: [{ optionId: "reject", name: "Rechazar" }],
      },
    }) + "\n",
  );
  await waitFor(() => sub2.events.some((e) => e.type === "ask" && e.title === "segunda"));
  const newId = sub2.events.find((e) => e.type === "ask" && e.title === "segunda").id;

  assert.ok(newId.startsWith(`${started.id}-g`));
  assert.notEqual(oldId, newId);

  // Responder con el id de la sesión anterior del gestor debe fallar con 409 y dejar el chat bloqueado
  assert.throws(() => mgr2.answerPermission(started.id, oldId, "reject"), (e) => e.status === 409);
  assert.equal(mgr2.list().find((c) => c.id === started.id)?.status, "blocked");
  assert.equal(h2.children[0].received.filter((m) => m.id === 2 && m.result).length, 0);

  // Responder con el id nuevo sí resuelve el permiso y devuelve el chat a idle
  const okRes = mgr2.answerPermission(started.id, newId, "reject");
  assert.deepEqual(okRes, { ok: true });
  assert.equal(mgr2.list().find((c) => c.id === started.id)?.status, "idle");
  const reply = h2.children[0].received.find((m) => m.id === 2 && m.result);
  assert.deepEqual(reply?.result, { outcome: { outcome: "selected", optionId: "reject" } });

  sub2.unsubscribe();
  mgr2.closeAll();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(cwd, { recursive: true, force: true });
});

test("multi-agente: registro cerrado, validación de id, args con --always-approve y errores por agente", async () => {
  assert.deepEqual(ACP_CHAT_AGENT_IDS, ["opencode", "grok"]);
  assert.equal(DEFAULT_ACP_CHAT_AGENT, "opencode");
  assert.deepEqual(ACP_CHAT_AGENTS.opencode.args, ["acp"]);
  assert.equal(ACP_CHAT_AGENTS.opencode.alwaysApprove, false);
  assert.deepEqual(ACP_CHAT_AGENTS.grok.args, ["agent", "--always-approve", "stdio"]);
  assert.equal(ACP_CHAT_AGENTS.grok.alwaysApprove, true);

  assert.equal(resolveAcpChatAgent(undefined)?.id, "opencode");
  assert.equal(resolveAcpChatAgent(null)?.id, "opencode");
  assert.equal(resolveAcpChatAgent("opencode")?.id, "opencode");
  assert.equal(resolveAcpChatAgent("grok")?.id, "grok");
  assert.equal(resolveAcpChatAgent(""), null);
  assert.equal(resolveAcpChatAgent("claude"), null);
  assert.equal(resolveAcpChatAgent("__proto__"), null);
  assert.equal(resolveAcpChatAgent("constructor"), null);
  assert.equal(resolveAcpChatAgent(123), null);
  assert.equal(getAcpChatAgent(undefined), null);

  // Detección por agente (solo grok instalado)
  const detected = detectAcpChatAgents((bin) => (bin === "grok" ? "/usr/local/bin/grok" : null));
  assert.deepEqual(detected, [
    { id: "opencode", label: "OpenCode", available: false, alwaysApprove: false },
    { id: "grok", label: "Grok Build", available: true, alwaysApprove: true },
  ]);

  // Errores 400 específicos por agente y validación estricta de id
  // El campo histórico `isAvailable()` (sin argumento) refleja disponibilidad de OpenCode.
  const mgrOnlyGrok = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : null),
    getEnv: async () => ({}),
    spawnFn: () => { throw new Error("not spawned"); },
  });
  assert.equal(mgrOnlyGrok.isAvailable(), false);
  assert.equal(mgrOnlyGrok.isAvailable("opencode"), false);
  assert.equal(mgrOnlyGrok.isAvailable("grok"), true);
  assert.deepEqual(mgrOnlyGrok.availableAgents(), [
    { id: "opencode", label: "OpenCode", available: false, alwaysApprove: false },
    { id: "grok", label: "Grok Build", available: true, alwaysApprove: true },
  ]);
  await assert.rejects(
    () => mgrOnlyGrok.start({ cwd: workCwd, agent: "unknown" }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => mgrOnlyGrok.start({ cwd: workCwd }),
    (e) => e.status === 400 && e.message === "OpenCode no está instalado en este host",
  );

  const mgrOnlyOpenCode = createAcpChatManager({
    findBin: (bin) => (bin === "opencode" ? "/fake/opencode" : null),
    getEnv: async () => ({}),
    spawnFn: () => { throw new Error("not spawned"); },
  });
  assert.equal(mgrOnlyOpenCode.isAvailable(), true);
  await assert.rejects(
    () => mgrOnlyOpenCode.start({ cwd: workCwd, agent: "grok" }),
    (e) => e.status === 400 && e.message === "Grok no está instalado en este host",
  );

  // Verificar argumentos exactos de spawn (sin lanzar grok real)
  const spawnedCalls = [];
  const h = makeMockSpawnHarness();
  const mgr = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : bin === "opencode" ? "/fake/opencode" : null),
    getEnv: async () => ({}),
    spawnFn: (bin, args) => {
      spawnedCalls.push({ bin, args: [...args] });
      return h.spawnFn();
    },
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
  });
  try {
    const grokChat = await mgr.start({ cwd: workCwd, agent: "grok" });
    const ocChat = await mgr.start({ cwd: workCwd });
    assert.equal(grokChat.agent, "grok");
    assert.equal(grokChat.alwaysApprove, true);
    assert.equal(ocChat.agent, "opencode");
    assert.equal(ocChat.alwaysApprove, false);
    assert.deepEqual(spawnedCalls[0], { bin: "/fake/grok", args: ["agent", "--always-approve", "stdio"] });
    assert.deepEqual(spawnedCalls[1], { bin: "/fake/opencode", args: ["acp"] });

    // Si Grok aun así manda session/request_permission, sigue funcionando
    const sub = collectFrames(mgr, grokChat.id);
    h.children[0].stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 8801,
        method: "session/request_permission",
        params: {
          sessionId: "ses_mock",
          title: "Confirmación extra",
          options: [{ optionId: "allow_once", name: "Permitir", kind: "allow_once" }],
        },
      }) + "\n",
    );
    await waitFor(() => sub.events.some((e) => e.type === "ask"));
    const ask = sub.events.find((e) => e.type === "ask");
    assert.equal(mgr.get(grokChat.id).status, "blocked");
    assert.deepEqual(mgr.answerPermission(grokChat.id, ask.id, "allow_once"), { ok: true });
    assert.equal(mgr.get(grokChat.id).status, "idle");
    sub.unsubscribe();
  } finally {
    mgr.closeAll();
  }
});

test("multi-agente: ignora notificaciones _x.ai/* sin ruido, traduce diff, lee _meta.agentVersion y soporta configOptions/set_model", async () => {
  const logs = [];
  const children = [];
  let nextPid = 71000;
  const makeGrokMockSpawn = ({ mode = "configOptions" } = {}) => () => {
    const ch = new EventEmitter();
    ch.pid = ++nextPid;
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.exitCode = null;
    ch.signalCode = null;
    ch.kill = () => true;
    ch.received = [];
    let buf = "";
    ch.stdin.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        ch.received.push(m);
        if (m.method === "initialize") {
          ch.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: m.id,
              result: { protocolVersion: 1, _meta: { agentVersion: "1.0.112" } },
            }) + "\n",
          );
        } else if (m.method === "session/new") {
          // Ráfaga de notificaciones propietarias _x.ai/* (incluyendo payload grande)
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session/setup", params: { phase: "auth" } }) + "\n");
          ch.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "_x.ai/mcp/servers_updated",
              params: { mcpServers: Array.from({ length: 40 }, (_, i) => ({ name: `srv-${i}`, pad: "x".repeat(400) })) },
            }) + "\n",
          );
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/models/update", params: { currentModelId: "grok-4.7" } }) + "\n");
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/settings/update", params: { tips: ["ok"] } }) + "\n");
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/announcements/update", params: { announcements: [] } }) + "\n");
          const result =
            mode === "configOptions"
              ? {
                  sessionId: "grok-ses-1",
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      currentValue: "grok-4.7",
                      options: [
                        { value: "grok-4.7", name: "Grok 4.7" },
                        { value: "grok-4.7-build-fast", name: "Grok 4.7 Fast" },
                      ],
                    },
                    {
                      id: "reasoning_effort",
                      name: "Reasoning Effort",
                      category: "thought_level",
                      currentValue: "medium",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "medium", name: "Medium" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
                }
              : {
                  sessionId: "grok-ses-legacy",
                  models: {
                    currentModelId: "grok-4.7",
                    availableModels: [
                      { modelId: "grok-4.7", name: "Grok 4.7" },
                      { modelId: "grok-4.6", name: "Grok 4.6" },
                    ],
                  },
                };
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n");
        } else if (m.method === "session/set_config_option") {
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\n");
        } else if (m.method === "session/set_model") {
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { _meta: { model: { Ok: m.params.modelId } } } }) + "\n");
        } else if (m.method === "session/prompt") {
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params: { queued: 0 } }) + "\n");
          ch.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: m.params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "diff-1",
                  title: "Edit file",
                  kind: "edit",
                  status: "completed",
                  locations: [{ path: "hola.txt" }],
                  content: [{ type: "diff", path: "hola.txt", oldText: "a", newText: "b" }],
                },
              },
            }) + "\n",
          );
          ch.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: m.params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", messageId: "gm-1", content: { type: "text", text: "pong" } },
              },
            }) + "\n",
          );
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    children.push(ch);
    return ch;
  };

  // 1. Grok con configOptions (model + reasoning_effort)
  const mgr1 = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : null),
    getEnv: async () => ({}),
    spawnFn: makeGrokMockSpawn({ mode: "configOptions" }),
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
    log: (l) => logs.push(l),
  });
  try {
    const chat = await mgr1.start({ cwd: workCwd, agent: "grok" });
    assert.equal(chat.model, "grok-4.7");
    assert.equal(chat.effort, "medium");

    const sub = collectFrames(mgr1, chat.id);
    const sessEv = sub.events.find((e) => e.type === "session");
    assert.equal(sessEv.agent, "grok");
    assert.equal(sessEv.name, "Grok Build");
    assert.equal(sessEv.version, "1.0.112");
    assert.equal(sessEv.alwaysApprove, true);

    const effRes = await mgr1.setConfig(chat.id, "reasoning_effort", "low");
    assert.equal(effRes.effort, "low");

    await mgr1.prompt(chat.id, "Reply with exactly: pong");
    await waitFor(() => sub.events.some((e) => e.type === "turn" && e.state === "ended"));
    const toolEv = sub.events.find((e) => e.type === "tool" && e.id === "diff-1");
    assert.equal(toolEv.command, "hola.txt");
    assert.ok(toolEv.output.includes("+++ after\nb"));
    const msg = sub.events.filter((e) => e.type === "message-delta").map((e) => e.text).join("");
    assert.equal(msg, "pong");
    // Ningún log de error ni ruido por _x.ai/*
    assert.equal(logs.some((l) => l.includes("invalid") || l.includes("_x.ai")), false);
    sub.unsubscribe();
  } finally {
    mgr1.closeAll();
  }

  // 2. Fallback a session/set_model cuando el agente solo devuelve `models`
  const extracted = extractConfigOptions({
    models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7", name: "Grok 4.7" }] },
  });
  assert.equal(extracted.modelMethod, "set_model");
  assert.equal(extracted.options[0].id, "model");

  const mgr2 = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : null),
    getEnv: async () => ({}),
    spawnFn: makeGrokMockSpawn({ mode: "modelsOnly" }),
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
  });
  try {
    const chat2 = await mgr2.start({ cwd: workCwd, agent: "grok" });
    const res = await mgr2.setConfig(chat2.id, "model", "grok-4.6");
    assert.equal(res.model, "grok-4.6");
    const lastChild = children[children.length - 1];
    assert.ok(lastChild.received.some((m) => m.method === "session/set_model" && m.params?.modelId === "grok-4.6"));
  } finally {
    mgr2.closeAll();
  }
});

test("multi-agente: compatibilidad de registros viejos sin agent, persistencia, applyTo por fila y resume usa agente guardado", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-compat-"));
  const dataFile = path.join(dir, "acp-chats.json");
  await fs.writeFile(
    dataFile,
    JSON.stringify({
      version: 1,
      chats: [
        {
          id: "c-legacy01",
          cwd: workCwd,
          agentSessionId: "ses_legacy",
          title: "Viejo OpenCode",
          createdAt: 1000,
          updatedAt: 2000,
          endedAt: 2000,
        },
        {
          id: "c-grok0001",
          agent: "grok",
          cwd: workCwd,
          agentSessionId: "ses_grok",
          title: "Chat Grok",
          createdAt: 3000,
          updatedAt: 4000,
          endedAt: 4000,
        },
        {
          id: "c-bogus001",
          agent: "invented-agent",
          cwd: workCwd,
          agentSessionId: "ses_bogus",
          createdAt: 5000,
          updatedAt: 5000,
        },
      ],
    }),
    "utf8",
  );

  const spawned = [];
  const h = makeMockSpawnHarness();
  const mgr = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : bin === "opencode" ? "/fake/opencode" : null),
    getEnv: async () => ({}),
    dataFile,
    spawnFn: (bin, args) => {
      spawned.push({ bin, args: [...args] });
      return h.spawnFn();
    },
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
  });

  try {
    const listed = mgr.list();
    assert.equal(listed.length, 2); // entrada corrupta ignorada
    const legacy = mgr.get("c-legacy01");
    const grok = mgr.get("c-grok0001");
    assert.equal(legacy.agent, "opencode");
    assert.equal(legacy.alwaysApprove, false);
    assert.equal(grok.agent, "grok");
    assert.equal(grok.alwaysApprove, true);

    // applyTo coloca cada chat solo en su fila (opencode vs grok) y mantiene claude intacto
    const rows = mgr.applyTo([
      { id: "claude", name: "Claude Code", online: true, running: false, panes: [] },
      { id: "opencode", name: "OpenCode", online: true, running: false, panes: [] },
      { id: "grok", name: "Grok CLI", online: true, running: false, panes: [] },
    ]);
    assert.equal(rows[0].panes.length, 0);
    assert.equal(rows[0].acpChat, undefined);
    assert.equal(rows[1].acpChat, true);
    assert.deepEqual(rows[1].panes.map((p) => p.paneId), ["acp:c-legacy01"]);
    assert.equal(rows[1].panes[0].statusSource, "acp");
    assert.equal(rows[2].acpChat, true);
    assert.deepEqual(rows[2].panes.map((p) => p.paneId), ["acp:c-grok0001"]);
    assert.equal(rows[2].panes[0].statusSource, "acp");
    assert.equal(rows[2].panes[0].alwaysApprove, true);

    // Reanudar usa el agente guardado (nunca cambia de agente)
    await mgr.resume("c-grok0001");
    await mgr.resume("c-legacy01");
    assert.deepEqual(spawned[0], { bin: "/fake/grok", args: ["agent", "--always-approve", "stdio"] });
    assert.deepEqual(spawned[1], { bin: "/fake/opencode", args: ["acp"] });

    // El JSON persistido ahora guarda `agent` explícito en ambos registros
    const saved = JSON.parse(await fs.readFile(dataFile, "utf8"));
    const byId = Object.fromEntries(saved.chats.map((c) => [c.id, c]));
    assert.equal(byId["c-legacy01"].agent, "opencode");
    assert.equal(byId["c-grok0001"].agent, "grok");
  } finally {
    mgr.closeAll();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Ronda 2 (Item 4): resume limpia configOptions/modelMethod/valores previos antes del replay y rechaza modelos obsoletos con 400 sin escribir al hijo", async () => {
  const children = [];
  let nextPid = 73000;
  let loadBehavior = "empty"; // "empty" | "replay-update"

  const spawnFn = () => {
    const ch = new EventEmitter();
    ch.pid = ++nextPid;
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.exitCode = null;
    ch.signalCode = null;
    ch.kill = () => true;
    ch.received = [];
    let buf = "";
    ch.stdin.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        ch.received.push(m);
        if (m.method === "initialize") {
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (m.method === "session/new") {
          ch.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "ses_r2_models",
                models: {
                  currentModelId: "A",
                  availableModels: [
                    { modelId: "A", name: "Model A" },
                    { modelId: "B", name: "Model B" },
                  ],
                },
              },
            }) + "\n",
          );
        } else if (m.method === "session/load") {
          if (loadBehavior === "replay-update") {
            ch.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: m.params.sessionId,
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: [
                      {
                        id: "model",
                        name: "Model",
                        category: "model",
                        currentValue: "D",
                        options: [
                          { value: "D", name: "Model D" },
                          { value: "E", name: "Model E" },
                        ],
                      },
                    ],
                  },
                },
              }) + "\n",
            );
          }
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\n");
        } else if (m.method === "session/set_config_option") {
          ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\n");
        }
      }
    });
    children.push(ch);
    return ch;
  };

  const mgr = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : null),
    getEnv: async () => ({}),
    spawnFn,
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
  });

  try {
    const started = await mgr.start({ cwd: workCwd, agent: "grok" });
    assert.equal(started.model, "A");
    assert.equal(started.configOptions.length, 1);

    // 1. Hijo 1 muere → resume con session/load vacío → catálogo y modelo visibles vaciados
    children[0].emit("exit", 0, null);
    loadBehavior = "empty";
    const resumed1 = await mgr.resume(started.id);
    assert.equal(resumed1.chat.model, "—");
    assert.deepEqual(resumed1.chat.configOptions, []);

    const child2 = children[1];
    const writesBefore = child2.received.length;
    await assert.rejects(
      () => mgr.setConfig(started.id, "model", "B"),
      (e) => e.status === 400,
    );
    assert.equal(child2.received.length, writesBefore, "no debe escribir al hijo cuando el modelo obsoleto se rechaza");

    // 2. Hijo 2 muere → resume con config_option_update durante el replay y session/load vacío → solo valen D y E
    child2.emit("exit", 0, null);
    loadBehavior = "replay-update";
    const resumed2 = await mgr.resume(started.id);
    assert.equal(resumed2.chat.model, "D");
    await assert.rejects(() => mgr.setConfig(started.id, "model", "B"), (e) => e.status === 400);
    const okSwitch = await mgr.setConfig(started.id, "model", "E");
    assert.equal(okSwitch.model, "E");
    const child3 = children[2];
    assert.ok(child3.received.some((m) => m.method === "session/set_config_option" && m.params?.value === "E"));
  } finally {
    mgr.closeAll();
  }
});

test("Ronda 2 (Item 5): _x.ai/* sin propiedad id se ignora; con id presente (null, 0, 'x') responde error -32601", async () => {
  const h = makeMockSpawnHarness();
  const logs = [];
  const mgr = createAcpChatManager({
    findBin: (bin) => (bin === "grok" ? "/fake/grok" : null),
    getEnv: async () => ({}),
    spawnFn: h.spawnFn,
    killFn: () => {
      const e = new Error("ESRCH");
      e.code = "ESRCH";
      throw e;
    },
    log: (l) => logs.push(l),
  });

  try {
    const started = await mgr.start({ cwd: workCwd, agent: "grok" });
    const ch = h.children[0];
    const baseCount = ch.received.length;

    // 1. id: undefined (JSON.stringify omite la clave `id`) → notificación, ignorada en silencio
    ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/test", id: undefined }) + "\n");
    // 2. id: null, 0, "x" → peticiones JSON-RPC con propiedad `id` presente → deben recibir -32601
    ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/test", id: null }) + "\n");
    ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/test", id: 0 }) + "\n");
    ch.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/test", id: "x" }) + "\n");

    await waitFor(() => ch.received.length >= baseCount + 3);
    const replies = ch.received.slice(baseCount);
    assert.equal(replies.length, 3);
    assert.deepEqual(
      replies.map((r) => ({ id: r.id, code: r.error?.code })),
      [
        { id: null, code: -32601 },
        { id: 0, code: -32601 },
        { id: "x", code: -32601 },
      ],
    );
    assert.equal(logs.some((l) => l.includes("invalid") || l.includes("_x.ai")), false);
    assert.equal(mgr.get(started.id).status, "idle");
  } finally {
    mgr.closeAll();
  }
});

test("Ronda 2 (Item 7): el resolvedor de binarios solo acepta rutas absolutas ejecutables", async () => {
  if (process.platform === "win32") return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-bin-guard-"));
  try {
    const execFile = path.join(dir, "grok");
    const nonExecFile = path.join(dir, "nonexec");
    const subDir = path.join(dir, "dirbin");
    await fs.writeFile(execFile, "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(execFile, 0o755);
    await fs.writeFile(nonExecFile, "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(nonExecFile, 0o644);
    await fs.mkdir(subDir, { recursive: true });

    assert.equal(isExecutableAbsPath(execFile), true);
    assert.equal(isExecutableAbsPath(nonExecFile), false);
    assert.equal(isExecutableAbsPath(subDir), false);
    assert.equal(isExecutableAbsPath("grok"), false);
    assert.equal(isExecutableAbsPath("./grok"), false);
    assert.equal(isExecutableAbsPath(""), false);

    // Directorios relativos en dirs se ignoran; solo directorios absolutos con binario ejecutable pasan
    assert.equal(findExecutableAbsBin("grok", [".", "./bin"]), null);
    assert.equal(findExecutableAbsBin("nonexec", [dir]), null);
    assert.equal(findExecutableAbsBin("dirbin", [dir]), null);
    assert.equal(findExecutableAbsBin("grok", [".", dir]), execFile);

    // El manager con spawn real rechaza rutas relativas, no ejecutables y directorios
    const mgrRel = createAcpChatManager({ findBin: () => "grok", getEnv: async () => ({}) });
    assert.equal(mgrRel.isAvailable("grok"), false);
    await assert.rejects(() => mgrRel.start({ cwd: workCwd, agent: "grok" }), (e) => e.status === 400);

    const mgrNonExec = createAcpChatManager({ findBin: () => nonExecFile, getEnv: async () => ({}) });
    assert.equal(mgrNonExec.isAvailable("grok"), false);
    await assert.rejects(() => mgrNonExec.start({ cwd: workCwd, agent: "grok" }), (e) => e.status === 400);

    const mgrDir = createAcpChatManager({ findBin: () => subDir, getEnv: async () => ({}) });
    assert.equal(mgrDir.isAvailable("grok"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Ronda 3 (Windows): win32 rechaza archivos sin extensión, prioriza .exe y conserva extensiones restantes detrás", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-win32-bin-"));
  try {
    const winExts = ["", ".exe", ".cmd", ".ps1", ".bat"];

    // 1. Archivo de texto sin extensión solo → null (nunca se acepta como ejecutable en win32)
    const plainOnly = path.join(dir, "solo");
    await fs.writeFile(plainOnly, "texto plano", "utf8");
    await fs.chmod(plainOnly, 0o644);
    assert.equal(isExecutableAbsPath(plainOnly, { platform: "win32" }), false);
    assert.equal(findExecutableAbsBin("solo", [dir], winExts, { platform: "win32" }), null);

    // 2. Archivo sin extensión junto a .exe (y .cmd) → gana .exe aunque `""` o `.cmd` vayan antes
    const grokPlain = path.join(dir, "grok");
    const grokCmd = path.join(dir, "grok.cmd");
    const grokExe = path.join(dir, "grok.exe");
    await fs.writeFile(grokPlain, "texto plano", "utf8");
    await fs.writeFile(grokCmd, "@echo off\r\n", "utf8");
    await fs.writeFile(grokExe, "MZ", "utf8");
    await fs.chmod(grokPlain, 0o644);
    await fs.chmod(grokCmd, 0o644);
    await fs.chmod(grokExe, 0o644);
    assert.equal(findExecutableAbsBin("grok", [dir], winExts, { platform: "win32" }), grokExe);
    assert.equal(findExecutableAbsBin("grok", [dir], ["", ".cmd", ".exe", ".bat"], { platform: "win32" }), grokExe);

    // 3. Sin .exe, las demás extensiones aceptadas (.cmd/.ps1/.bat) siguen funcionando detrás de .exe (OpenCode en Windows)
    const ocPlain = path.join(dir, "opencode");
    const ocCmd = path.join(dir, "opencode.cmd");
    await fs.writeFile(ocPlain, "shim posix", "utf8");
    await fs.writeFile(ocCmd, "@echo off\r\n", "utf8");
    assert.equal(findExecutableAbsBin("opencode", [dir], winExts, { platform: "win32" }), ocCmd);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
