import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { deflateSync } from "node:zlib";
import { KITTY_FILTER_MODE } from "./kitty-filter.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  ATTACH_HISTORY_LINES,
  CONTROL_FRAME_MAX_BYTES,
  FRAME_KIND,
  FRAME_MAX_PAYLOAD_BYTES,
  LIVE_FIT_MAX_COLS,
  LIVE_FIT_MAX_ROWS,
  LIVE_FIT_MIN_COLS,
  LIVE_FIT_MIN_ROWS,
  LIVE_HEADLESS_COLS,
  LIVE_HEADLESS_ROWS,
  LIVE_AUTO_FIT_GRANT_TTL_MS,
  LIVE_AUTO_FIT_GRANTS_MAX,
  createFrameDecoder,
  createHerdrAttachManager,
  decodeBase64Strict,
  encodeAttachWrite,
  encodeCredit,
  encodeFrame,
  encodeResizePayload,
  isHeadlessSize,
  isValidAutoFitToken,
  isValidFitDims,
  isValidMouseInputBytes,
} from "./herdr-attach.mjs";

function parseSseChunks(chunks) {
  const raw = chunks.join("");
  const events = [];
  for (const block of raw.split("\n\n")) {
    if (!block.trim() || block.startsWith(":")) continue;
    let event = "message";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (data) events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

/** Fake herdr-core transport en memoria (emula hello en plano → modo enmarcado). */
function createFakeCore(options = {}) {
  const transports = [];
  const calls = [];
  const sentFrames = [];
  const creditsByChannel = new Map();
  const inputByChannel = new Map();
  const resizesByChannel = new Map();
  const closedChannels = [];
  let nextChannel = 1;

  function connect() {
    const emitter = new EventEmitter();
    let framed = false;
    let destroyed = false;
    const decoder = createFrameDecoder();

    const pushToClient = (buf) => {
      if (destroyed) return;
      const frag = options.fragment ?? buf.length;
      for (let i = 0; i < buf.length; i += frag) {
        emitter.emit("data", buf.subarray(i, i + frag));
      }
    };

    const transport = {
      kind: "fake-core",
      destroyed: () => destroyed,
      pushToClient,
      drop() {
        if (destroyed) return;
        destroyed = true;
        emitter.emit("close");
      },
      writableLength: () => 0,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        emitter.emit("close");
      },
      onData: (cb) => emitter.on("data", cb),
      onError: (cb) => emitter.on("error", cb),
      onClose: (cb) => emitter.on("close", cb),
      write(chunk) {
        if (destroyed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!framed) {
          const line = buf.toString("utf8").trim();
          const req = JSON.parse(line);
          calls.push(req);
          assert.equal(req.method, "hello");
          framed = true;
          if (!options.noHello) {
            pushToClient(
              Buffer.from(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { framed: true, generation: 1, features: ["framed", "attach", "resize_notifications"] },
                }) + "\n",
              ),
            );
          }
          return;
        }
        for (const fr of decoder.push(buf)) {
          sentFrames.push(fr);
          if (fr.channel === 0 && fr.kind === FRAME_KIND.DATA) {
            const req = JSON.parse(fr.payload.toString("utf8"));
            calls.push(req);
            if (req.method === "terminal.get") {
              const info = options.terminals?.[req.params.terminal];
              if (!info) {
                pushToClient(
                  encodeFrame(
                    0,
                    FRAME_KIND.DATA,
                    Buffer.from(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: req.id,
                        error: { code: -32000, message: "not_found", data: { kind: "not_found" } },
                      }),
                    ),
                  ),
                );
              } else {
                pushToClient(
                  encodeFrame(
                    0,
                    FRAME_KIND.DATA,
                    Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: info })),
                  ),
                );
              }
            } else if (req.method === "terminal.attach") {
              if (options.attachError) {
                pushToClient(
                  encodeFrame(
                    0,
                    FRAME_KIND.DATA,
                    Buffer.from(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: req.id,
                        error: { code: -32000, message: "not_found", data: { kind: "not_found" } },
                      }),
                    ),
                  ),
                );
                continue;
              }
              const ch = nextChannel++;
              const tinfo = options.terminals?.[req.params.terminal] ?? { cols: req.params.cols, rows: req.params.rows, state: "live" };
              const replyCols = req.params.observe === false && options.honorAttachSize ? req.params.cols : tinfo.cols;
              const replyRows = req.params.observe === false && options.honorAttachSize ? req.params.rows : tinfo.rows;
              const reply = encodeFrame(
                0,
                FRAME_KIND.DATA,
                Buffer.from(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: {
                      channel: ch,
                      resize_notifications: true,
                      automatic_input: true,
                      terminal: { cols: replyCols, rows: replyRows, state: "live" },
                    },
                  }),
                ),
              );
              const initialData = options.initialData ?? Buffer.from("\x1b[32mhola\x1b[0m");
              const parts = [reply];
              if (initialData.length > 0) parts.push(encodeFrame(ch, FRAME_KIND.DATA, initialData));
              pushToClient(Buffer.concat(parts));
              options.onAttach?.({ channel: ch, params: req.params, pushToClient, transport });
            }
          } else if (fr.channel > 0) {
            const allowedKinds = options.allowResize
              ? [FRAME_KIND.DATA, FRAME_KIND.CREDIT, FRAME_KIND.CLOSE, FRAME_KIND.RESIZE]
              : [FRAME_KIND.DATA, FRAME_KIND.CREDIT, FRAME_KIND.CLOSE];
            assert.ok(allowedKinds.includes(fr.kind), `unexpected outbound kind ${fr.kind}`);
            if (fr.kind === FRAME_KIND.CREDIT) {
              const n = fr.payload.readUInt32LE(0);
              creditsByChannel.set(fr.channel, (creditsByChannel.get(fr.channel) ?? 0) + n);
            } else if (fr.kind === FRAME_KIND.DATA) {
              const arr = inputByChannel.get(fr.channel) ?? [];
              arr.push(Buffer.from(fr.payload));
              inputByChannel.set(fr.channel, arr);
            } else if (fr.kind === FRAME_KIND.RESIZE) {
              const arr = resizesByChannel.get(fr.channel) ?? [];
              arr.push({ cols: fr.payload.readUInt16LE(0), rows: fr.payload.readUInt16LE(2) });
              resizesByChannel.set(fr.channel, arr);
            } else if (fr.kind === FRAME_KIND.CLOSE) {
              closedChannels.push(fr.channel);
            }
          }
        }
      },
    };
    transports.push(transport);
    return Promise.resolve(transport);
  }

  return { connect, transports, calls, sentFrames, creditsByChannel, inputByChannel, resizesByChannel, closedChannels };
}

test("frame codec handles 1-byte fragmentation, zero payloads, and rejects >16 MiB payloads", () => {
  const dec = createFrameDecoder();
  const f1 = encodeFrame(1, FRAME_KIND.DATA, Buffer.from("abc"));
  const f2 = encodeFrame(2, FRAME_KIND.CLOSE, Buffer.alloc(0));
  const f3 = encodeCredit(1, 12345);
  const wire = Buffer.concat([f1, f2, f3]);

  const out = [];
  for (let i = 0; i < wire.length; i++) {
    out.push(...dec.push(wire.subarray(i, i + 1)));
  }
  assert.equal(out.length, 3);
  assert.equal(out[0].channel, 1);
  assert.equal(out[0].kind, FRAME_KIND.DATA);
  assert.equal(out[0].payload.toString("utf8"), "abc");
  assert.equal(out[1].channel, 2);
  assert.equal(out[1].kind, FRAME_KIND.CLOSE);
  assert.equal(out[1].payload.length, 0);
  assert.equal(out[2].channel, 1);
  assert.equal(out[2].kind, FRAME_KIND.CREDIT);
  assert.equal(out[2].payload.readUInt32LE(0), 12345);

  // Oversized payload header rejected immediately (channel > 0 > 16 MiB, channel 0 > 1 MiB)
  const badData = Buffer.alloc(9);
  badData.writeUInt32LE(1, 0);
  badData[4] = FRAME_KIND.DATA;
  badData.writeUInt32LE(FRAME_MAX_PAYLOAD_BYTES + 1, 5);
  assert.throws(() => createFrameDecoder().push(badData), /exceeds limit/);

  const badCtrl = Buffer.alloc(9);
  badCtrl.writeUInt32LE(0, 0);
  badCtrl[4] = FRAME_KIND.DATA;
  badCtrl.writeUInt32LE(CONTROL_FRAME_MAX_BYTES + 1, 5);
  assert.throws(() => createFrameDecoder().push(badCtrl), /exceeds limit/);
});

test("encodeAttachWrite forbids RESIZE/FOCUS/FACTS, unauthorized RPCs, and observe DATA", () => {
  for (const kind of [FRAME_KIND.RESIZE, FRAME_KIND.FOCUS, FRAME_KIND.FACTS, FRAME_KIND.AUTOMATIC_INPUT, FRAME_KIND.SIZE_CONTROL]) {
    assert.throws(() => encodeAttachWrite({ channel: 1, kind, payload: Buffer.alloc(4) }, true), /not allowed/);
  }
  for (const method of ["terminal.resize", "terminal.send", "terminal.keys", "terminal.run", "terminal.kill", "server.stop"]) {
    assert.throws(() => encodeAttachWrite({ rpc: { jsonrpc: "2.0", id: 1, method, params: {} } }, true), /not allowed/);
  }
  assert.throws(
    () => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.DATA, payload: Buffer.from("x"), interactive: false }, true),
    /observe/,
  );
  assert.ok(encodeAttachWrite({ channel: 1, kind: FRAME_KIND.DATA, payload: Buffer.from("x"), interactive: true }, true));
});

test("decodeBase64Strict accepts valid base64 and rejects malformed/empty/oversized", () => {
  assert.deepEqual(decodeBase64Strict(Buffer.from("hello").toString("base64")), Buffer.from("hello"));
  assert.equal(decodeBase64Strict(""), null);
  assert.equal(decodeBase64Strict("not!valid!b64"), null);
  assert.equal(decodeBase64Strict("abc"), null);
  assert.equal(decodeBase64Strict(Buffer.alloc(100, 65).toString("base64"), 50), null);
});

test("multiplexes multiple viewers over one framed connection with CREDIT and zero RESIZE/FOCUS/FACTS", async (t) => {
  const core = createFakeCore({
    fragment: 7,
    terminals: {
      t1: { cols: 132, rows: 40, state: "live" },
      t2: { cols: 90, rows: 30, state: "live" },
    },
  });
  const mgr = createHerdrAttachManager({ connect: core.connect, coalesceMs: 5, keepaliveMs: 0 });
  t.after(() => mgr.closeAll());

  const chunks1 = [];
  const chunks2 = [];
  let open1 = null;
  let open2 = null;

  const v1 = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    write: (s) => { chunks1.push(s); return true; },
    end: () => {},
    onOpen: (info) => { open1 = info; chunks1.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`); },
  });
  const v2 = await mgr.openViewer({
    id: "hc:t2",
    mode: "interactive",
    ownerKey: "dev-1",
    write: (s) => { chunks2.push(s); return true; },
    end: () => {},
    onOpen: (info) => { open2 = info; chunks2.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`); },
  });

  assert.equal(v1.ok, true);
  assert.equal(v2.ok, true);
  assert.equal(core.transports.length, 1, "one shared connection");
  assert.deepEqual([open1.cols, open1.rows, open1.mode], [132, 40, "observe"]);
  assert.deepEqual([open2.cols, open2.rows, open2.mode], [90, 30, "interactive"]);

  await delay(20);
  const ev1 = parseSseChunks(chunks1);
  const ev2 = parseSseChunks(chunks2);
  assert.equal(ev1[0].event, "open");
  assert.equal(Buffer.from(ev1[1].data.b64, "base64").toString("utf8"), "\x1b[32mhola\x1b[0m");
  assert.equal(Buffer.from(ev2[1].data.b64, "base64").toString("utf8"), "\x1b[32mhola\x1b[0m");

  // Verify attach RPC params
  const attaches = core.calls.filter((c) => c.method === "terminal.attach");
  assert.equal(attaches.length, 2);
  assert.deepEqual(attaches[0].params, {
    terminal: "t1",
    cols: 132,
    rows: 40,
    observe: true,
    history: ATTACH_HISTORY_LINES,
    resize_notifications: true,
  });
  assert.deepEqual(attaches[1].params, {
    terminal: "t2",
    cols: 90,
    rows: 30,
    observe: false,
    history: ATTACH_HISTORY_LINES,
    resize_notifications: true,
    resumed: true,
  });

  // CREDIT accounted for both channels
  const expectedLen = Buffer.from("\x1b[32mhola\x1b[0m").length;
  assert.equal(core.creditsByChannel.get(1), expectedLen);
  assert.equal(core.creditsByChannel.get(2), expectedLen);

  // Input rules: observe → 409, unknown sid → 404, wrong owner → 404, keyboard → 400, interactive mouse → 200 DATA
  const wheelSeq = Buffer.from("\x1b[<64;10;5M");
  assert.equal(mgr.sendInput(v1.sid, wheelSeq).status, 409);
  assert.equal(mgr.sendInput("unknown-sid", wheelSeq).status, 404);
  assert.equal(mgr.sendInput(v2.sid, wheelSeq, { ownerKey: "other" }).status, 404);
  assert.equal(mgr.sendInput(v2.sid, Buffer.from("x"), { ownerKey: "dev-1" }).status, 400);
  const inp = mgr.sendInput(v2.sid, wheelSeq, { ownerKey: "dev-1" });
  assert.equal(inp.ok, true);
  assert.equal(core.inputByChannel.get(2)[0].toString("utf8"), "\x1b[<64;10;5M");

  // No RESIZE, FOCUS, or FACTS ever sent
  assert.equal(
    core.sentFrames.some((f) => [FRAME_KIND.RESIZE, FRAME_KIND.FOCUS, FRAME_KIND.FACTS].includes(f.kind)),
    false,
  );

  // Detach sends CLOSE
  v1.detach();
  v2.detach();
  assert.deepEqual(core.closedChannels.sort(), [1, 2]);
  assert.equal(mgr.stats().viewers, 0);
  assert.equal(mgr.stats().channels, 0);
});

test("coalesces rapid DATA frames, caps single event size, and flushes DATA before RESIZE/SIZE_CONTROL/CLOSE", async (t) => {
  let attached = null;
  const core = createFakeCore({
    terminals: { t5: { cols: 80, rows: 24, state: "live" } },
    initialData: Buffer.alloc(0),
    onAttach: (a) => { attached = a; },
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 20,
    maxEventBytes: 100,
    keepaliveMs: 0,
  });
  t.after(() => mgr.closeAll());

  const chunks = [];
  let ended = false;
  const v = await mgr.openViewer({
    id: "hc:t5",
    mode: "observe",
    write: (s) => { chunks.push(s); return true; },
    end: () => { ended = true; },
    onOpen: (info) => chunks.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`),
  });
  assert.equal(v.ok, true);

  // Push two small frames within coalesce window → merged into 1 data event before resize
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, Buffer.from("part1-")));
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, Buffer.from("part2")));
  const resizeBuf = Buffer.alloc(4);
  resizeBuf.writeUInt16LE(110, 0);
  resizeBuf.writeUInt16LE(35, 2);
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.RESIZE, resizeBuf));

  // Push 250 bytes → split into 3 events (100, 100, 50)
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, Buffer.alloc(250, 65)));

  // SIZE_CONTROL frame
  const scBuf = Buffer.alloc(5);
  scBuf.writeUInt16LE(120, 0);
  scBuf.writeUInt16LE(40, 2);
  scBuf[4] = 1;
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.SIZE_CONTROL, scBuf));

  // Core CLOSE with exited
  attached.pushToClient(
    encodeFrame(attached.channel, FRAME_KIND.CLOSE, Buffer.from(JSON.stringify({ reason: "exited", exit_code: 0 }))),
  );

  const evs = parseSseChunks(chunks);
  assert.equal(ended, true);
  assert.equal(evs[0].event, "open");
  assert.equal(evs[1].event, "data");
  assert.equal(Buffer.from(evs[1].data.b64, "base64").toString("utf8"), "part1-part2");
  assert.equal(evs[2].event, "resize");
  assert.deepEqual(evs[2].data, { cols: 110, rows: 35 });

  const bigDatas = evs.slice(3, 6);
  assert.deepEqual(
    bigDatas.map((e) => Buffer.from(e.data.b64, "base64").length),
    [100, 100, 50],
  );
  assert.equal(evs[6].event, "resize");
  assert.deepEqual(evs[6].data, { cols: 120, rows: 40 });
  assert.equal(evs[7].event, "close");
  assert.equal(evs[7].data.reason, "exited");
  assert.equal(evs[7].data.terminalEnded, true);
  assert.equal(evs[7].data.exitCode, 0);
});

test("enforces maxViewers (429), slow viewer drop, input rate cap (429), and reconnect backoff", async (t) => {
  let time = 10_000;
  let slowFlag = false;
  let lastAttached = null;
  const core = createFakeCore({
    terminals: { t1: { cols: 80, rows: 24, state: "live" } },
    initialData: Buffer.alloc(0),
    onAttach: (a) => { lastAttached = a; },
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    now: () => time,
    maxViewers: 2,
    coalesceMs: 0,
    keepaliveMs: 0,
    inputRateMaxRequests: 2,
    inputRateWindowMs: 1000,
  });
  t.after(() => mgr.closeAll());

  const chunks1 = [];
  const chunks2 = [];
  const v1 = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    write: (s) => { chunks1.push(s); return true; },
    end: () => {},
    isSlow: () => slowFlag,
    onOpen: () => {},
  });
  const ch1 = lastAttached.channel;
  const v2 = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    write: (s) => { chunks2.push(s); return true; },
    end: () => {},
    onOpen: () => {},
  });
  assert.equal(v1.ok, true);
  assert.equal(v2.ok, true);

  // 3rd viewer hits maxViewers → 429
  const v3 = await mgr.openViewer({ id: "hc:t1", mode: "observe", write: () => true, end: () => {}, onOpen: () => {} });
  assert.equal(v3.ok, false);
  assert.equal(v3.status, 429);

  // Input rate limit per sid (using valid SGR mouse wheel reports)
  const wheelA = Buffer.from("\x1b[<64;10;5M");
  const wheelB = Buffer.from("\x1b[<65;10;5M");
  assert.equal(mgr.sendInput(v1.sid, wheelA).ok, true);
  assert.equal(mgr.sendInput(v1.sid, wheelB).ok, true);
  assert.equal(mgr.sendInput(v1.sid, wheelA).status, 429);
  time += 1001;
  assert.equal(mgr.sendInput(v1.sid, wheelB).ok, true);

  // Slow viewer is dropped when DATA arrives, without writing more bytes to saturated stream or affecting v2
  let destroyedCount = 0;
  slowFlag = true;
  const beforeSlowDrop = chunks1.length;
  lastAttached.pushToClient(encodeFrame(ch1, FRAME_KIND.DATA, Buffer.from("burst")));
  assert.equal(mgr.stats().viewers, 1);
  assert.ok(core.closedChannels.includes(ch1));
  assert.equal(chunks1.length, beforeSlowDrop, "must not write more SSE data to already-saturated viewer");

  // Drop core connection → v2 receives core_disconnected, backoff activates
  core.transports[0].drop();
  const ev2 = parseSseChunks(chunks2);
  assert.equal(ev2[ev2.length - 1].event, "close");
  assert.equal(ev2[ev2.length - 1].data.reason, "core_disconnected");
  assert.equal(ev2[ev2.length - 1].data.terminalEnded, false);
  assert.equal(mgr.stats().failures, 1);
  assert.equal(mgr.stats().retryAt, time + 1000);

  // During backoff, openViewer returns 503 immediately without reconnecting
  const duringBackoff = await mgr.openViewer({ id: "hc:t1", mode: "observe", write: () => true, end: () => {}, onOpen: () => {} });
  assert.equal(duringBackoff.ok, false);
  assert.equal(duringBackoff.status, 503);
  assert.equal(core.transports.length, 1);

  // After backoff expires, reconnects cleanly and resets failures
  time += 1000;
  const v4 = await mgr.openViewer({ id: "hc:t1", mode: "observe", write: () => true, end: () => {}, onOpen: () => {} });
  assert.equal(v4.ok, true);
  assert.equal(core.transports.length, 2);
  assert.equal(mgr.stats().failures, 0);
  v4.detach();
});

test("POSIX Unix socket transport speaks framed attach directly to a fake socket core", async (t) => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "mt3k-live-sock-"));
  const sockPath = join(dir, "core.sock");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const server = createNetServer((sock) => {
    let framed = false;
    let lineBuf = "";
    const dec = createFrameDecoder();
    sock.on("data", (chunk) => {
      if (!framed) {
        lineBuf += chunk.toString("utf8");
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(lineBuf.slice(0, nl));
        framed = true;
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { framed: true, generation: 1, features: ["resize_notifications"] } }) + "\n");
        return;
      }
      for (const fr of dec.push(chunk)) {
        if (fr.channel === 0 && fr.kind === FRAME_KIND.DATA) {
          const req = JSON.parse(fr.payload.toString("utf8"));
          if (req.method === "terminal.get") {
            sock.write(encodeFrame(0, FRAME_KIND.DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { cols: 100, rows: 32, state: "live" } }))));
          } else if (req.method === "terminal.attach") {
            const reply = encodeFrame(0, FRAME_KIND.DATA, Buffer.from(JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { channel: 7, resize_notifications: true, automatic_input: true, terminal: { cols: 100, rows: 32, state: "live" } },
            })));
            const paint = encodeFrame(7, FRAME_KIND.DATA, Buffer.from("unix-socket-ok"));
            sock.write(Buffer.concat([reply, paint]));
          }
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(() => server.close());

  const mgr = createHerdrAttachManager({
    env: { HC_SOCKET: sockPath },
    getHcPath: () => "/fake/hc",
    coalesceMs: 0,
    keepaliveMs: 0,
  });
  t.after(() => mgr.closeAll());

  const chunks = [];
  const v = await mgr.openViewer({
    id: "hc:t9",
    mode: "observe",
    write: (s) => { chunks.push(s); return true; },
    end: () => {},
    onOpen: (info) => chunks.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`),
  });
  assert.equal(v.ok, true);
  assert.equal(mgr.stats().transport, "unix-socket");
  const evs = parseSseChunks(chunks);
  assert.equal(evs[0].event, "open");
  assert.deepEqual([evs[0].data.cols, evs[0].data.rows], [100, 32]);
  assert.equal(Buffer.from(evs[1].data.b64, "base64").toString("utf8"), "unix-socket-ok");
  v.detach();
});

test("server-side Kitty filter strips APC and blanks placeholders while CREDIT accounts for original bytes", async (t) => {
  let attached = null;
  const core = createFakeCore({
    terminals: { t7: { cols: 80, rows: 24, state: "live" } },
    initialData: Buffer.alloc(0),
    onAttach: (a) => { attached = a; },
  });
  const mgr = createHerdrAttachManager({ connect: core.connect, coalesceMs: 0, keepaliveMs: 0 });
  t.after(() => mgr.closeAll());

  const chunks = [];
  const v = await mgr.openViewer({
    id: "hc:t7",
    mode: "observe",
    write: (s) => { chunks.push(s); return true; },
    end: () => {},
    onOpen: (info) => chunks.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`),
  });
  assert.equal(v.ok, true);

  // Frame 1: pure Kitty APC chunk (4100+ bytes) -> zero SSE data events, full CREDIT returned
  const apcOnly = Buffer.from(`\x1b_Ga=T,U=1,q=2,f=100,i=1,m=0;${"A".repeat(4096)}\x1b\\`);
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, apcOnly));

  // Frame 2: placeholder row with SGR
  const phFrame = Buffer.from("\x1b[38;2;96;70;210m\u{10EEEE}\u0305\u030d\u{10EEEE}\u0305\u030e\x1b[0mOK");
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, phFrame));

  const evs = parseSseChunks(chunks);
  // Only 1 data event (pure APC frame emitted nothing)
  const dataEvs = evs.filter((e) => e.event === "data");
  assert.equal(dataEvs.length, 1);
  assert.equal(Buffer.from(dataEvs[0].data.b64, "base64").toString("utf8"), "\x1b[38;2;96;70;210m  \x1b[0mOK");

  // CREDIT must equal ORIGINAL byte count (apcOnly + phFrame)
  assert.equal(core.creditsByChannel.get(attached.channel), apcOnly.length + phFrame.length);
  v.detach();
});

test("Round 2 Security 1: throwing logger inside coalesce timer never escapes uncaught and still drops viewer", async (t) => {
  let receive;
  let slow = false;
  const out = [];
  const connect = () =>
    Promise.resolve({
      kind: "fake",
      onData: (fn) => { receive = fn; },
      onClose: () => {},
      onError: () => {},
      destroy: () => {},
      writableLength: () => 0,
      write(b) {
        if (b[0] === 123) {
          receive(Buffer.from('{"id":1,"result":{"framed":true}}\n'));
          return;
        }
        if (b.readUInt32LE(0)) return;
        const { method, id } = JSON.parse(b.subarray(9).toString("utf8"));
        const result =
          method === "terminal.get"
            ? { state: "live", cols: 80, rows: 24 }
            : { channel: 1, resize_notifications: true };
        receive(encodeFrame(0, 0, JSON.stringify({ id, result })));
      },
    });
  const mgr = createHerdrAttachManager({
    connect,
    coalesceMs: 4,
    keepaliveMs: 0,
    log() {
      throw new Error("simulated log failure");
    },
  });
  t.after(() => mgr.closeAll());

  let uncaught = null;
  const onUncaught = (e) => { uncaught = e; };
  process.once("uncaughtException", onUncaught);
  t.after(() => process.removeListener("uncaughtException", onUncaught));

  const v = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    write: (s) => { out.push(s); return true; },
    end: () => {},
    isSlow: () => slow,
  });
  assert.equal(v.ok, true);
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("test")));
  slow = true;
  await delay(25);

  assert.equal(uncaught, null, "no uncaught exception from timer");
  assert.equal(mgr.stats().viewers, 0, "viewer must be cleaned up even when logger throws");
  assert.ok(mgr.stats().logErrors >= 1, "log error counted");
});

test("Round 2 Security 2/3/5/6/7/8: slow RESIZE drop, late attach CLOSE, channel reuse collision, exact 600x400 grid, RESIZE cancels partial APC, absent core backoff", async (t) => {
  // 1. Slow RESIZE drop + exact 600x400 geometry + bounded CLOSE + RESIZE after partial APC
  let receive;
  let delayed = null;
  let late = false;
  let reuseBeforeAck = false;
  const sentToCore = [];
  const out = [];
  let slow = false;
  let destroyed = 0;

  const connect = () =>
    Promise.resolve({
      kind: "fake",
      onData: (fn) => { receive = fn; },
      onClose: () => {},
      onError: () => {},
      destroy: () => {},
      writableLength: () => 0,
      write(b) {
        if (b[0] === 123) {
          receive(Buffer.from('{"id":1,"result":{"framed":true}}\n'));
          return;
        }
        const ch = b.readUInt32LE(0);
        if (ch > 0) {
          sentToCore.push({ channel: ch, kind: b[4] });
          return;
        }
        const { method, id } = JSON.parse(b.subarray(9).toString("utf8"));
        const result =
          method === "terminal.get"
            ? { state: "live", cols: 600, rows: 400 }
            : { channel: late ? 2 : reuseBeforeAck ? 1 : 3, resize_notifications: true };
        const reply = encodeFrame(0, 0, JSON.stringify({ id, result }));
        if (late && method === "terminal.attach") delayed = reply;
        else receive(reply);
      },
    });

  const mgr = createHerdrAttachManager({ connect, rpcTimeoutMs: 15, coalesceMs: 0, keepaliveMs: 0 });
  t.after(() => mgr.closeAll());

  // Security 6: 600x400 preserved without silent clamping to 500x300
  reuseBeforeAck = true;
  const a = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    ownerKey: "device:A",
    write: (s) => { out.push(s); return true; },
    end: () => {},
    destroy: () => { destroyed++; },
    isSlow: () => slow,
  });
  assert.equal(a.ok, true);
  assert.deepEqual([a.cols, a.rows], [600, 400]);

  // Security 7: partial APC interrupted by RESIZE + CAN recovery paint is NOT swallowed
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("\x1b_Gpartial")));
  const rsz = Buffer.alloc(4);
  rsz.writeUInt16LE(140, 0);
  rsz.writeUInt16LE(50, 2);
  receive(encodeFrame(1, FRAME_KIND.RESIZE, rsz));
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("\x18recovered")));
  assert.ok(out.some((s) => s.includes("event: resize") && s.includes('"cols":140')));
  assert.ok(out.some((s) => s.includes(Buffer.from("\x18recovered").toString("base64"))));

  // Security 2: RESIZE frames when slow must drop viewer and NOT write to saturated stream
  slow = true;
  const beforeResizeCount = out.length;
  for (let i = 0; i < 3; i++) {
    const buf = Buffer.alloc(4);
    buf.writeUInt16LE(80 + i, 0);
    buf.writeUInt16LE(24, 2);
    receive(encodeFrame(1, FRAME_KIND.RESIZE, buf));
  }
  assert.equal(out.length - beforeResizeCount, 0, "no resize written to slow viewer");
  assert.equal(mgr.stats().viewers, 0);
  assert.ok(destroyed >= 1);
  assert.equal(mgr.stats().closingChannels, 1, "channel 1 reserved until CLOSE ack");

  // Security 5: late DATA on unacknowledged closing channel 1 is dropped; reusing channel 1 before ack trips collision
  slow = false;
  const beforeLateData = out.length;
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("A")));
  assert.equal(out.length, beforeLateData, "late data on closing channel dropped");

  const collided = await mgr.openViewer({
    id: "hc:t2",
    mode: "observe",
    write: (s) => { out.push(s); return true; },
    end: () => {},
  });
  assert.equal(collided.ok, false, "premature channel reuse before CLOSE ack must be rejected");
  assert.equal(mgr.stats().connected, false, "ambiguous connection dropped on channel collision");

  // Reconnect fresh (advance backoff using a new manager) for Security 3: late attach reply gets CLOSE
  const mgr2 = createHerdrAttachManager({ connect, rpcTimeoutMs: 15, coalesceMs: 0, keepaliveMs: 0 });
  t.after(() => mgr2.closeAll());
  reuseBeforeAck = false;
  late = false;
  const keepAlive = await mgr2.openViewer({ id: "hc:t1", mode: "observe", write: () => true, end: () => {} });
  assert.equal(keepAlive.ok, true);

  late = true;
  const timedOut = await mgr2.openViewer({ id: "hc:t3", mode: "observe", write: () => true, end: () => {} });
  assert.equal(timedOut.status, 504);
  const beforeLateReply = sentToCore.length;
  receive(delayed);
  const lateCloses = sentToCore.slice(beforeLateReply).filter((f) => f.channel === 2 && f.kind === FRAME_KIND.CLOSE);
  assert.equal(lateCloses.length, 1, "late attach reply must trigger immediate CLOSE on channel 2");
  assert.equal(mgr2.stats().viewers, 1);
  assert.equal(mgr2.stats().channels, 1);
  // Core acks CLOSE on channel 2 → closingChannels clears
  receive(encodeFrame(2, FRAME_KIND.CLOSE, Buffer.alloc(0)));
  assert.equal(mgr2.stats().closingChannels, 0);

  // Security 8: absent core applies backoff between probes
  let probes = 0;
  let time = 50_000;
  const absent = createHerdrAttachManager({
    platform: "linux",
    getHcPath: () => "/fake/hc",
    now: () => time,
    probe: () => {
      probes += 1;
      return false;
    },
  });
  t.after(() => absent.closeAll());
  const r1 = await absent.openViewer({ id: "hc:t1", write: () => true, end: () => {} });
  const probesAfterFirst = probes;
  assert.equal(r1.status, 503);
  assert.ok(absent.stats().retryAt > time, "absent core must set backoff retryAt");
  const r2 = await absent.openViewer({ id: "hc:t1", write: () => true, end: () => {} });
  assert.equal(r2.status, 503);
  assert.equal(probes, probesAfterFirst, "no extra probes during backoff window");
});

test("Round 2 Security 4: isValidMouseInputBytes accepts only SGR & X10 mouse reports and rejects keyboard/URXVT/truncated/mixed", () => {
  // Valid SGR & X10 (single and concatenated)
  assert.equal(isValidMouseInputBytes(Buffer.from("\x1b[<64;20;5M")), true);
  assert.equal(isValidMouseInputBytes(Buffer.from("\x1b[<65;1;1m\x1b[<64;200;120M")), true);
  assert.equal(isValidMouseInputBytes(Buffer.from("\x1b[M !#")), true);
  assert.equal(isValidMouseInputBytes(Buffer.from("\x1b[M\x60\x30\x25\x1b[<64;10;5M")), true);

  // Rejected: plain text, controls, URXVT, truncated, mixed, out-of-range coords
  for (const bad of [
    "",
    "x",
    "ls\r",
    "\x03",
    "\x1b[A",
    "\x1b[1000;1;1M", // URXVT / reviewer case
    "\x1b[27;1;1M",   // URXVT / reviewer case
    "\x1b[64;10;5M",  // URXVT
    "\x1b[<64;10;5Mx",
    "\x1b[<64;20;5M\x1b[3~",
    "\x1b[<64;10;",   // truncated
    "\x1b[M !",       // truncated X10
    "\x1b[M\x03!!",   // control byte inside X10
    "\x1b[<64;0;5M",  // zero col
    "\x1b[<64;5;0M",  // zero row
    "\x1b[<300;5;5M", // Pb > 255
  ]) {
    assert.equal(isValidMouseInputBytes(Buffer.from(bad, "latin1")), false, `must reject: ${JSON.stringify(bad)}`);
  }
});

test("Round 2 Security-2 follow-ups: timed-out expiry drops conn, atomic grid & frame lengths, observe resize_notifications, SIZE_CONTROL byte continuity", async (t) => {
  let receive;
  let delayed = null;
  let modeCfg = { late: false, partialGrid: false, resizeNotif: true };
  let clock = 1000;
  let nextCh = 1;
  const sent = [];

  const connect = () => ({
    onData(fn) { receive = fn; },
    onClose() {},
    onError() {},
    destroy() {},
    write(buf) {
      if (buf[0] === 123) {
        receive(Buffer.from(JSON.stringify({ id: 1, result: { framed: true, generation: 1 } }) + "\n"));
        return;
      }
      const ch = buf.readUInt32LE(0);
      const kind = buf[4];
      if (ch !== 0) {
        sent.push({ ch, kind });
        return;
      }
      const { method, id } = JSON.parse(buf.subarray(9).toString("utf8"));
      const result =
        method === "terminal.get"
          ? { state: "live", cols: 600, rows: 400 }
          : {
              channel: nextCh++,
              resize_notifications: modeCfg.resizeNotif,
              ...(modeCfg.partialGrid ? { terminal: { cols: 100 } } : {}),
            };
      const reply = encodeFrame(0, FRAME_KIND.DATA, Buffer.from(JSON.stringify({ id, result })));
      if (modeCfg.late && method === "terminal.attach") delayed = reply;
      else receive(reply);
    },
  });

  // 1) Atomic geometry pair: partial reply.terminal { cols: 100 } falls back to full get pair 600x400 (never 100x400)
  // 2) Short 4-byte SIZE_CONTROL ignored; 5-byte same-size SIZE_CONTROL preserves split ESC + [31m and split Kitty placeholder
  const mgr = createHerdrAttachManager({ now: () => clock, connect, rpcTimeoutMs: 15, coalesceMs: 0, keepaliveMs: 0 });
  t.after(() => mgr.closeAll());
  const out = [];
  modeCfg = { late: false, partialGrid: true, resizeNotif: true };
  const v = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    write: (s) => { out.push(s); return true; },
    end: () => {},
  });
  assert.equal(v.ok, true);
  assert.deepEqual([v.cols, v.rows], [600, 400], "partial attach terminal must fall back atomically to get cols×rows");

  // Short 4-byte SIZE_CONTROL (missing flags byte) must be ignored
  const beforeShort = out.length;
  receive(encodeFrame(v.cols ? 1 : 1, FRAME_KIND.SIZE_CONTROL, Buffer.from([80, 0, 24, 0])));
  assert.equal(out.length, beforeShort, "4-byte SIZE_CONTROL must be ignored");

  // Valid 4-byte RESIZE to 81x25 + CAN cancels incomplete APC and delivers recovery paint
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("\x1b_Gpartial")));
  receive(encodeFrame(1, FRAME_KIND.RESIZE, Buffer.from([81, 0, 25, 0])));
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("\x18paint")));
  const afterCan = out.map((s) => JSON.parse(s.split("data: ")[1]));
  assert.deepEqual(afterCan[afterCan.length - 2], { cols: 81, rows: 25 });
  assert.equal(Buffer.from(afterCan[afterCan.length - 1].b64, "base64").toString("hex"), "187061696e74");

  // Same-size 5-byte SIZE_CONTROL must NOT lose an in-flight ESC byte or split Kitty placeholder
  const beforeSplit = out.length;
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("\x1b")));
  receive(encodeFrame(1, FRAME_KIND.SIZE_CONTROL, Buffer.from([81, 0, 25, 0, 1])));
  receive(encodeFrame(1, FRAME_KIND.DATA, Buffer.from("[31m")));
  const splitHex = out
    .slice(beforeSplit)
    .map((s) => JSON.parse(s.split("data: ")[1]))
    .filter((x) => x.b64)
    .map((x) => Buffer.from(x.b64, "base64").toString("hex"))
    .join("");
  assert.equal(splitHex, "1b5b33316d", "ESC before same-size SIZE_CONTROL must not be dropped");

  // 3) Observe without resize_notifications confirmation closes channel and returns 503
  modeCfg = { late: false, partialGrid: false, resizeNotif: false };
  const sentBeforeObs = sent.length;
  const obsRejected = await mgr.openViewer({ id: "hc:t2", mode: "observe", write: () => true, end: () => {} });
  assert.equal(obsRejected.ok, false);
  assert.equal(obsRejected.status, 503);
  assert.equal(
    sent.slice(sentBeforeObs).some((f) => f.kind === FRAME_KIND.CLOSE),
    true,
    "rejected observe attach must send CLOSE on its channel",
  );

  // 4) Timed-out attach expiry drops uncertain connection so late reply cannot leak a channel
  modeCfg = { late: true, partialGrid: false, resizeNotif: true };
  const t1 = await mgr.openViewer({ id: "hc:t3", mode: "observe", write: () => true, end: () => {} });
  assert.equal(t1.status, 504);
  clock += 60_001;
  const t2 = await mgr.openViewer({ id: "hc:t4", mode: "observe", write: () => true, end: () => {} });
  assert.equal(t2.status, 504);
  assert.equal(mgr.stats().connected, false, "expired unresolved timed-out attach must drop uncertain connection");
  assert.equal(mgr.stats().viewers, 0);
  void delayed;
});

test("herdr-attach images mode emits SSE image events (with dedupe) and rejects invalid kittyMode", async (t) => {
  let attached = null;
  const core = createFakeCore({
    terminals: { t1: { cols: 80, rows: 24, state: "live" } },
    initialData: Buffer.alloc(0),
    onAttach: (a) => { attached = a; },
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 0,
    keepaliveMs: 0,
  });
  t.after(() => mgr.closeAll());

  const bad = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    kittyMode: "bogus",
    write: () => true,
    end: () => {},
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);

  const chunks = [];
  let openInfo = null;
  const v = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    kittyMode: KITTY_FILTER_MODE.IMAGES,
    write: (s) => { chunks.push(s); return true; },
    end: () => {},
    onOpen: (info) => { openInfo = info; chunks.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`); },
  });
  assert.equal(v.ok, true);
  assert.equal(openInfo.images, true);

  // Minimal 1x1 RGBA PNG
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const idat = deflateSync(Buffer.from([0, 255, 0, 0, 255]));
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const b64 = png.toString("base64");
  const payload = Buffer.from(
    `\x1b_Ga=T,U=1,q=2,f=100,i=77,c=6,r=4,m=0;${b64}\x1b\\\x1b[38;2;0;0;77m\u{10EEEE}\u0305\u0305\x1b[39m`,
    "utf8",
  );
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, payload));
  attached.pushToClient(encodeFrame(attached.channel, FRAME_KIND.DATA, Buffer.from(`\x1b_Ga=T,U=1,q=2,f=100,i=77,c=6,r=4,m=0;${b64}\x1b\\`)));

  const evs = parseSseChunks(chunks);
  const imgEvs = evs.filter((e) => e.event === "image");
  const dataEvs = evs.filter((e) => e.event === "data");
  assert.equal(imgEvs.length, 2);
  assert.equal(imgEvs[0].data.id, 77);
  assert.equal(imgEvs[0].data.cols, 6);
  assert.equal(imgEvs[0].data.rows, 4);
  assert.equal(imgEvs[0].data.pngB64, b64);
  assert.equal("pngB64" in imgEvs[1].data, false, "second identical frame must be deduped");
  assert.equal(imgEvs[1].data.hash, imgEvs[0].data.hash);

  const decodedText = dataEvs.map((e) => Buffer.from(e.data.b64, "base64").toString("utf8")).join("");
  assert.equal(decodedText.includes("\x1b_G"), false, "APC must be stripped");
  assert.equal(decodedText.includes("\u{10EEEE}\u0305\u0305"), true, "placeholder must be preserved in images mode");
  v.detach();
});

test("encodeAttachWrite gates RESIZE on interactive+fit, 4-byte payload, and valid dims while keeping FOCUS/FACTS forbidden", () => {
  const validPayload = encodeResizePayload(80, 24);
  assert.equal(validPayload.length, 4);
  assert.equal(validPayload.readUInt16LE(0), 80);
  assert.equal(validPayload.readUInt16LE(2), 24);

  // Valid boundary values pass with interactive+fit
  for (const [c, r] of [
    [LIVE_FIT_MIN_COLS, LIVE_FIT_MIN_ROWS],
    [LIVE_FIT_MAX_COLS, LIVE_FIT_MAX_ROWS],
    [50, 40],
  ]) {
    assert.equal(isValidFitDims(c, r), true);
    const frame = encodeAttachWrite(
      { channel: 1, kind: FRAME_KIND.RESIZE, payload: encodeResizePayload(c, r), interactive: true, fit: true },
      true,
    );
    assert.equal(frame[4], FRAME_KIND.RESIZE);
    assert.equal(frame.readUInt16LE(9), c);
    assert.equal(frame.readUInt16LE(11), r);
  }

  // Missing fit or interactive, or non-boolean truthy values rejected
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: validPayload, interactive: true, fit: false }, true), /not allowed/);
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: validPayload, interactive: false, fit: true }, true), /not allowed/);
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: validPayload }, true), /not allowed/);
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: validPayload, interactive: 1, fit: true }, true), /booleans/);
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: validPayload, interactive: true, fit: "1" }, true), /booleans/);
  assert.throws(() => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.DATA, payload: Buffer.from("x"), interactive: 1 }, true), /booleans/);

  // Wrong payload length rejected
  for (const len of [0, 2, 3, 5]) {
    assert.throws(
      () => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: Buffer.alloc(len), interactive: true, fit: true }, true),
      /invalid RESIZE payload/,
    );
  }

  // Out-of-range dims rejected
  for (const [c, r] of [
    [LIVE_FIT_MIN_COLS - 1, 24],
    [LIVE_FIT_MAX_COLS + 1, 24],
    [80, LIVE_FIT_MIN_ROWS - 1],
    [80, LIVE_FIT_MAX_ROWS + 1],
    [0, 0],
  ]) {
    assert.equal(isValidFitDims(c, r), false);
    const bad = Buffer.alloc(4);
    bad.writeUInt16LE(c, 0);
    bad.writeUInt16LE(r, 2);
    assert.throws(
      () => encodeAttachWrite({ channel: 1, kind: FRAME_KIND.RESIZE, payload: bad, interactive: true, fit: true }, true),
      /out of range/,
    );
  }

  // Non-integer dims rejected by isValidFitDims
  assert.equal(isValidFitDims(80.5, 24), false);
  assert.equal(isValidFitDims(80, NaN), false);
  assert.equal(isValidFitDims("80", 24), false);

  // FOCUS and FACTS remain forbidden even with interactive+fit
  for (const kind of [FRAME_KIND.FOCUS, FRAME_KIND.FACTS, FRAME_KIND.AUTOMATIC_INPUT, FRAME_KIND.SIZE_CONTROL]) {
    assert.throws(
      () => encodeAttachWrite({ channel: 1, kind, payload: validPayload, interactive: true, fit: true }, true),
      /not allowed/,
    );
  }
});

test("fit mode attaches without changing geometry, resizes only via sendResize with rate-limit last-one-wins, and enforces strict ownerKey/booleans", async (t) => {
  const core = createFakeCore({
    terminals: { t1: { cols: 200, rows: 120, state: "live" } },
    allowResize: true,
    initialData: Buffer.from("ready"),
  });
  let clock = 1000;
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 0,
    keepaliveMs: 0,
    resizeMinIntervalMs: 40,
    now: () => clock,
  });
  t.after(() => mgr.closeAll());

  // fit rejected in observe mode or when non-boolean
  const obsFit = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    fit: true,
    write: () => true,
    end: () => {},
  });
  assert.equal(obsFit.ok, false);
  assert.equal(obsFit.status, 400);

  for (const badFit of [1, "1", "true", {}, null]) {
    const r = await mgr.openViewer({
      id: "hc:t1",
      mode: "interactive",
      fit: badFit,
      write: () => true,
      end: () => {},
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
  }

  // Non-fit interactive viewer attaches at terminal size (200x120) and refuses sendResize (409)
  const plain = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    ownerKey: "owner",
    write: () => true,
    end: () => {},
  });
  assert.equal(plain.ok, true);
  assert.equal(plain.fit, false);
  assert.deepEqual([plain.cols, plain.rows], [200, 120]);
  assert.equal(mgr.sendResize(plain.sid, 60, 30, { ownerKey: "owner" }).status, 409);

  // Fit interactive viewer attaches at terminal's current size (200x120) without emitting RESIZE
  const fitChunks = [];
  let fitOpen = null;
  const fitV = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    ownerKey: "dev-a",
    fit: true,
    write: (s) => { fitChunks.push(s); return true; },
    end: () => {},
    onOpen: (info) => { fitOpen = info; fitChunks.push(`event: open\ndata: ${JSON.stringify(info)}\n\n`); },
  });
  assert.equal(fitV.ok, true);
  assert.equal(fitV.fit, true);
  assert.deepEqual([fitOpen.cols, fitOpen.rows, fitOpen.fit], [200, 120, true]);
  assert.equal(core.resizesByChannel.get(2), undefined, "openViewer with fit must not send RESIZE");

  const attaches = core.calls.filter((c) => c.method === "terminal.attach");
  assert.deepEqual([attaches[1].params.cols, attaches[1].params.rows, attaches[1].params.observe], [200, 120, false]);

  // Negative checks on sendResize (including mandatory ownerKey)
  assert.equal(mgr.sendResize("", 60, 30, { ownerKey: "dev-a" }).status, 400);
  assert.equal(mgr.sendResize(fitV.sid, 60, 30).status, 400, "missing ownerKey must fail closed");
  assert.equal(mgr.sendResize(fitV.sid, 60, 30, { ownerKey: "" }).status, 400, "empty ownerKey must fail closed");
  assert.equal(mgr.sendResize("nope", 60, 30, { ownerKey: "dev-a" }).status, 404);
  assert.equal(mgr.sendResize(fitV.sid, 60, 30, { ownerKey: "dev-b" }).status, 404);
  assert.equal(mgr.sendResize(fitV.sid, 19, 30, { ownerKey: "dev-a" }).status, 400);
  assert.equal(mgr.sendResize(fitV.sid, 60, 201, { ownerKey: "dev-a" }).status, 400);

  // First resize goes out immediately
  const r1 = mgr.sendResize(fitV.sid, 64, 32, { ownerKey: "dev-a" });
  assert.deepEqual(r1, { ok: true, cols: 64, rows: 32, queued: false });
  assert.deepEqual(core.resizesByChannel.get(2), [{ cols: 64, rows: 32 }]);

  // Rapid resizes within 40ms window coalesce so only the last wins
  clock += 10;
  const r2 = mgr.sendResize(fitV.sid, 70, 34, { ownerKey: "dev-a" });
  assert.equal(r2.queued, true);
  clock += 10;
  const r3 = mgr.sendResize(fitV.sid, 88, 36, { ownerKey: "dev-a" });
  assert.equal(r3.queued, true);
  assert.deepEqual(core.resizesByChannel.get(2), [{ cols: 64, rows: 32 }]);

  // Wait for throttle timer to flush the last queued resize
  clock += 50;
  await delay(60);
  assert.deepEqual(core.resizesByChannel.get(2), [
    { cols: 64, rows: 32 },
    { cols: 88, rows: 36 },
  ]);

  // SSE resize events emitted for both committed resizes
  const resizeEvents = parseSseChunks(fitChunks).filter((e) => e.event === "resize").map((e) => e.data);
  assert.deepEqual(resizeEvents, [
    { cols: 64, rows: 32 },
    { cols: 88, rows: 36 },
  ]);

  // Queue one more resize and immediately detach: must cancel timer and never emit RESIZE after CLOSE
  clock += 5;
  const r4 = mgr.sendResize(fitV.sid, 99, 40, { ownerKey: "dev-a" });
  assert.equal(r4.queued, true);
  fitV.detach();
  await delay(60);
  assert.deepEqual(core.resizesByChannel.get(2), [
    { cols: 64, rows: 32 },
    { cols: 88, rows: 36 },
  ]);
  assert.equal(core.closedChannels.includes(2), true);
  plain.detach();
});

test("non-fit attach never inherits fit geometry: downgrades to observe while fit resized, waits bounded restore after close", async (t) => {
  const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
  const core = createFakeCore({
    terminals,
    allowResize: true,
    initialData: Buffer.from("ok"),
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 0,
    keepaliveMs: 0,
    resizeMinIntervalMs: 0,
    fitRestoreTimeoutMs: 80,
    fitRestorePollMs: 15,
  });
  t.after(() => mgr.closeAll());

  // 1. Fit viewer opens but has NOT resized yet -> another normal attach stays interactive
  const fitV = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
  assert.equal(fitV.ok, true);
  const normalBefore = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
  assert.equal(normalBefore.mode, "interactive");
  normalBefore.detach();

  // 2. Fit viewer resizes to 50x40 -> concurrent non-fit attach MUST downgrade to observe (observeReason=fit_active)
  assert.equal(mgr.sendResize(fitV.sid, 50, 40, { ownerKey: "owner" }).ok, true);
  terminals.t1 = { cols: 50, rows: 40, state: "live" };

  let openDuring = null;
  const normalDuring = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openDuring = info; },
  });
  assert.equal(normalDuring.ok, true);
  assert.equal(normalDuring.mode, "observe");
  assert.equal(normalDuring.observeReason, "fit_active");
  assert.equal(openDuring.mode, "observe");
  assert.equal(openDuring.observeReason, "fit_active");
  const attachDuring = core.calls.filter((c) => c.method === "terminal.attach").at(-1);
  assert.equal(attachDuring.params.observe, true);
  normalDuring.detach();

  // 3. Fit viewer closes and core takes 35ms to restore 200x120 -> non-fit attach waits and attaches interactive at 200x120
  fitV.detach();
  setTimeout(() => { terminals.t1 = { cols: 200, rows: 120, state: "live" }; }, 35);
  const normalAfterRestore = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
  });
  assert.equal(normalAfterRestore.ok, true);
  assert.equal(normalAfterRestore.mode, "interactive");
  assert.deepEqual([normalAfterRestore.cols, normalAfterRestore.rows], [200, 120]);
  normalAfterRestore.detach();

  // 4. Slow/stuck restore: fit viewer resizes to 60x30 and detaches, core keeps returning 60x30 past timeout -> fallback to observe
  const fitV2 = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
  assert.equal(mgr.sendResize(fitV2.sid, 60, 30, { ownerKey: "owner" }).ok, true);
  terminals.t1 = { cols: 60, rows: 30, state: "live" };
  fitV2.detach();

  let openStuck = null;
  const normalStuck = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openStuck = info; },
  });
  assert.equal(normalStuck.ok, true);
  assert.equal(normalStuck.mode, "observe");
  assert.equal(normalStuck.observeReason, "fit_restoring");
  assert.equal(openStuck.mode, "observe");
  assert.equal(openStuck.observeReason, "fit_restoring");
  normalStuck.detach();
});

test("two fit viewers closing in either order never let a normal attach lock in a temporary fit size", async (t) => {
  for (const order of ["reverse", "forward"]) {
    const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
    const core = createFakeCore({
      terminals,
      allowResize: true,
      honorAttachSize: true,
      initialData: Buffer.from("ok"),
    });
    const mgr = createHerdrAttachManager({
      connect: core.connect,
      coalesceMs: 0,
      keepaliveMs: 0,
      resizeMinIntervalMs: 0,
      fitRestoreTimeoutMs: 120,
      fitRestorePollMs: 15,
    });
    t.after(() => mgr.closeAll());

    const a = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(mgr.sendResize(a.sid, 50, 40, { ownerKey: "owner" }).ok, true);
    terminals.t1 = { cols: 50, rows: 40, state: "live" };

    const b = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(mgr.sendResize(b.sid, 90, 25, { ownerKey: "owner" }).ok, true);
    terminals.t1 = { cols: 90, rows: 25, state: "live" };

    if (order === "reverse") {
      // B closes first -> core falls back to A's 50x40; then A closes -> 35ms later core restores 200x120
      b.detach();
      terminals.t1 = { cols: 50, rows: 40, state: "live" };
      a.detach();
    } else {
      // A closes first -> core stays at B's 90x25; then B closes -> 35ms later core restores 200x120
      a.detach();
      b.detach();
    }

    const pending = mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
    setTimeout(() => { terminals.t1 = { cols: 200, rows: 120, state: "live" }; }, 35);
    const normal = await pending;
    assert.equal(normal.ok, true, `${order}: normal attach ok`);
    assert.equal(normal.mode, "interactive", `${order}: restored normal attach interactive`);
    assert.deepEqual([normal.cols, normal.rows], [200, 120], `${order}: must not inherit temporary fit size`);
    const lastAttach = core.calls.filter((c) => c.method === "terminal.attach").at(-1);
    assert.equal(lastAttach.params.observe, false);
    assert.deepEqual([lastAttach.params.cols, lastAttach.params.rows], [200, 120]);
    normal.detach();

    // Also verify timeout fallback to observe if reverse-closed A's 50x40 never clears in time
    if (order === "reverse") {
      const a2 = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(mgr.sendResize(a2.sid, 50, 40, { ownerKey: "owner" }).ok, true);
      terminals.t1 = { cols: 50, rows: 40, state: "live" };
      const b2 = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(mgr.sendResize(b2.sid, 90, 25, { ownerKey: "owner" }).ok, true);
      terminals.t1 = { cols: 90, rows: 25, state: "live" };
      b2.detach();
      terminals.t1 = { cols: 50, rows: 40, state: "live" };
      a2.detach();

      const stuck = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(stuck.ok, true);
      assert.equal(stuck.mode, "observe");
      assert.equal(stuck.observeReason, "fit_restoring");
      stuck.detach();
    }
  }
});

test("closeAll resolves pending openViewer sleeping in fit restoration and clears pendingViewers", async () => {
  const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
  const core = createFakeCore({
    terminals,
    allowResize: true,
    honorAttachSize: true,
    initialData: Buffer.from("ok"),
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 0,
    keepaliveMs: 0,
    resizeMinIntervalMs: 0,
    fitRestoreTimeoutMs: 500,
    fitRestorePollMs: 50,
  });

  const a = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
  assert.equal(mgr.sendResize(a.sid, 50, 40, { ownerKey: "owner" }).ok, true);
  terminals.t1 = { cols: 50, rows: 40, state: "live" };
  a.detach();

  const pending = mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
  await delay(10);
  mgr.closeAll();

  const res = await Promise.race([pending, delay(300, "unresolved")]);
  assert.notEqual(res, "unresolved", "closeAll must wake pending sleepTracked wait");
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(mgr.stats().pendingViewers, 0);
});

test("fit streak overflow (256 vs 257 distinct sizes) still treats initial reading as temporary until terminal changes or falls back to observe", async (t) => {
  for (const n of [256, 257]) {
    const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
    const core = createFakeCore({
      terminals,
      allowResize: true,
      honorAttachSize: true,
      initialData: Buffer.from("ok"),
    });
    const mgr = createHerdrAttachManager({
      connect: core.connect,
      coalesceMs: 0,
      keepaliveMs: 0,
      resizeMinIntervalMs: 0,
      fitRestoreTimeoutMs: 120,
      fitRestorePollMs: 15,
    });
    t.after(() => mgr.closeAll());

    const a = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
    for (let i = 0; i < n; i++) {
      assert.equal(mgr.sendResize(a.sid, 20 + i, 40, { ownerKey: "owner" }).ok, true);
    }
    a.detach();
    terminals.t1 = { cols: 20, rows: 40, state: "live" };
    setTimeout(() => { terminals.t1 = { cols: 200, rows: 120, state: "live" }; }, 35);

    const v = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(v.ok, true, `n=${n}`);
    assert.equal(v.mode, "interactive", `n=${n}: must wait for restored size`);
    assert.deepEqual([v.cols, v.rows], [200, 120], `n=${n}: must not inherit 20x40`);
    const lastAttach = core.calls.filter((c) => c.method === "terminal.attach").at(-1);
    assert.equal(lastAttach.params.observe, false);
    v.detach();

    // Overflowed streak with unchanged terminal.get past timeout must fall back to observe
    if (n === 257) {
      const a2 = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
      for (let i = 0; i < n; i++) {
        assert.equal(mgr.sendResize(a2.sid, 20 + i, 41, { ownerKey: "owner" }).ok, true);
      }
      a2.detach();
      terminals.t1 = { cols: 20, rows: 41, state: "live" };
      const stuck = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(stuck.ok, true);
      assert.equal(stuck.mode, "observe");
      assert.equal(stuck.observeReason, "fit_restoring");
      stuck.detach();
    }
  }
});

test("open event reports headless=true only for interactive 200x120 terminals with no other fit viewer", async (t) => {
  assert.equal(LIVE_HEADLESS_COLS, 200);
  assert.equal(LIVE_HEADLESS_ROWS, 120);
  assert.equal(isHeadlessSize(200, 120), true);
  assert.equal(isHeadlessSize(120, 40), false);
  assert.equal(isHeadlessSize(200, 119), false);

  const terminals = {
    t1: { cols: LIVE_HEADLESS_COLS, rows: LIVE_HEADLESS_ROWS, state: "live" },
    t2: { cols: 120, rows: 40, state: "live" },
  };
  const core = createFakeCore({
    terminals,
    allowResize: true,
    initialData: Buffer.from("ok"),
  });
  const mgr = createHerdrAttachManager({
    connect: core.connect,
    coalesceMs: 0,
    keepaliveMs: 0,
    resizeMinIntervalMs: 0,
    fitRestoreTimeoutMs: 100,
    fitRestorePollMs: 15,
  });
  t.after(() => mgr.closeAll());

  // 1. Unwatched headless terminal opened interactively -> headless: true
  let open1 = null;
  const v1 = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { open1 = info; },
  });
  assert.equal(v1.ok, true);
  assert.equal(v1.headless, true);
  assert.equal(open1.headless, true);
  v1.detach();

  // 2. Non-headless terminal (e.g. another client attached at 120x40) -> headless: false
  let open2 = null;
  const v2 = await mgr.openViewer({
    id: "hc:t2",
    mode: "interactive",
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { open2 = info; },
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.headless, false);
  assert.equal(open2.headless, false);
  v2.detach();

  // 3. Observe mode on 200x120 -> headless: false
  let openObs = null;
  const vObs = await mgr.openViewer({
    id: "hc:t1",
    mode: "observe",
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openObs = info; },
  });
  assert.equal(vObs.ok, true);
  assert.equal(vObs.headless, false);
  assert.equal(openObs.headless, false);
  vObs.detach();

  // 4. Another fit viewer is open (even before first resize) -> concurrent viewer sees headless: false
  const fitV = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: true,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
  });
  assert.equal(fitV.ok, true);
  assert.equal(fitV.headless, true);

  let openConcurrent = null;
  const vConcurrent = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openConcurrent = info; },
  });
  assert.equal(vConcurrent.ok, true);
  assert.equal(vConcurrent.mode, "interactive");
  assert.equal(vConcurrent.headless, false);
  assert.equal(openConcurrent.headless, false);
  vConcurrent.detach();

  // 5. After fit viewer resizes -> concurrent non-fit viewer sees observe(fit_active) + headless: false
  assert.equal(mgr.sendResize(fitV.sid, 90, 32, { ownerKey: "owner" }).ok, true);
  terminals.t1 = { cols: 90, rows: 32, state: "live" };

  let openFitActive = null;
  const vFitActive = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openFitActive = info; },
  });
  assert.equal(vFitActive.ok, true);
  assert.equal(vFitActive.mode, "observe");
  assert.equal(vFitActive.observeReason, "fit_active");
  assert.equal(vFitActive.headless, false);
  assert.equal(openFitActive.headless, false);
  vFitActive.detach();

  // 6. After fit viewer closes and core restores 200x120 -> next viewer gets headless: true again
  fitV.detach();
  setTimeout(() => { terminals.t1 = { cols: 200, rows: 120, state: "live" }; }, 25);
  let openRestored = null;
  const vRestored = await mgr.openViewer({
    id: "hc:t1",
    mode: "interactive",
    fit: false,
    ownerKey: "owner",
    write: () => true,
    end: () => {},
    onOpen: (info) => { openRestored = info; },
  });
  assert.equal(vRestored.ok, true);
  assert.equal(vRestored.mode, "interactive");
  assert.equal(vRestored.headless, true);
  assert.equal(openRestored.headless, true);
  assert.equal(isValidAutoFitToken(vRestored.autoFitToken), true);
  assert.equal(openRestored.autoFitToken, vRestored.autoFitToken);
  vRestored.detach();
});

test("Round 3: token-based auto-fit grants are clock-independent, single-winner, invalidate on handoff/close, reject stale/cross-terminal/invalid tokens, and preserve manual fit", async (t) => {
  assert.ok(LIVE_AUTO_FIT_GRANT_TTL_MS > 0);
  assert.ok(LIVE_AUTO_FIT_GRANTS_MAX >= 16);

  // Format validation of auto token
  assert.equal(isValidAutoFitToken("a".repeat(32)), true);
  assert.equal(isValidAutoFitToken("0123456789abcdef0123456789abcdef"), true);
  for (const bad of ["", "abc", "g".repeat(32), "A".repeat(32), "a".repeat(31), "a".repeat(33), null, 123]) {
    assert.equal(isValidAutoFitToken(bad), false, `must reject invalid token: ${String(bad)}`);
  }

  // 1. Injected clock: simultaneous opens, +2999ms, +3001ms, and +200000ms while holder stays connected -> NEVER two auto-fits
  for (const gapMs of [0, 2999, 3001, 200_000]) {
    let clock = 10_000;
    const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
    const core = createFakeCore({ terminals, allowResize: true, initialData: Buffer.from("ok") });
    const mgr = createHerdrAttachManager({
      connect: core.connect,
      now: () => clock,
      coalesceMs: 0,
      keepaliveMs: 0,
      resizeMinIntervalMs: 0,
      autoFitGrantTtlMs: 3000,
    });
    t.after(() => mgr.closeAll());

    const open = (opts = {}) =>
      mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {}, ...opts });

    const initial = gapMs === 0 ? await Promise.all([open(), open()]) : [await open()];
    if (gapMs > 0) {
      clock += gapMs;
      initial.push(await open());
    }
    assert.equal(initial.filter((v) => v.headless).length, 1, `gap=${gapMs}: exactly one headless:true`);
    assert.equal(initial.filter((v) => isValidAutoFitToken(v.autoFitToken)).length, 1, `gap=${gapMs}: exactly one token`);

    const winnerInit = initial.find((v) => v.headless);
    const loser = initial.find((v) => !v.headless);
    assert.equal(loser.autoFitToken, undefined);

    winnerInit.detach();
    const winnerFit = await open({ fit: true, autoFitToken: winnerInit.autoFitToken });
    assert.equal(winnerFit.ok, true);
    assert.equal(winnerFit.fit, true, `gap=${gapMs}: winner token succeeds even after ${gapMs}ms`);
    assert.equal(mgr.stats().autoFitGrants, 0);

    assert.equal(mgr.sendResize(winnerFit.sid, 80, 30, { ownerKey: "owner" }).ok, true);
    assert.equal(mgr.sendResize(loser.sid, 100, 30, { ownerKey: "owner" }).status, 409);
    assert.equal(core.resizesByChannel.size, 1, `gap=${gapMs}: only winner emitted RESIZE`);

    winnerFit.detach();
    loser.detach();
    assert.equal(mgr.stats().viewers, 0);
    assert.equal(mgr.stats().autoFitGrants, 0);
  }

  // 2. Holder closes without reconnecting -> next viewer IMMEDIATELY gets headless:true + NEW token that invalidates the old one;
  // test BOTH arrival orders of stale token vs new token AND BOTH close orders
  for (const arrivalOrder of ["stale-first", "new-first"]) {
    for (const closeOrder of ["loser-first", "winner-first"]) {
      let clock = 20_000;
      const terminals = { t1: { cols: 200, rows: 120, state: "live" } };
      const core = createFakeCore({ terminals, allowResize: true, initialData: Buffer.from("ok") });
      const mgr = createHerdrAttachManager({
        connect: core.connect,
        now: () => clock,
        coalesceMs: 0,
        keepaliveMs: 0,
        resizeMinIntervalMs: 0,
        fitRestoreTimeoutMs: 100,
        fitRestorePollMs: 15,
        autoFitGrantTtlMs: 3000,
      });
      t.after(() => mgr.closeAll());

      // A opens and disconnects without reconnecting yet
      const aInit = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(aInit.headless, true);
      const tokenA = aInit.autoFitToken;
      aInit.detach();

      // B opens 1ms later (no 3s wait!) -> gets headless:true + NEW tokenB, invalidating tokenA
      clock += 1;
      const bInit = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(bInit.headless, true, `${arrivalOrder}/${closeOrder}: B immediately gets headless:true`);
      const tokenB = bInit.autoFitToken;
      assert.notEqual(tokenB, tokenA);
      bInit.detach();

      let aReconn;
      let bFit;
      if (arrivalOrder === "stale-first") {
        // Stale A arrives BEFORE B's fit=1 -> A gets interactive WITHOUT fit, does NOT touch B's grant, and zero RESIZE
        aReconn = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: tokenA, ownerKey: "owner", write: () => true, end: () => {} });
        assert.equal(aReconn.ok, true);
        assert.equal(aReconn.mode, "interactive");
        assert.equal(aReconn.fit, false, "stale token must open without fit");
        assert.equal(aReconn.headless, false);
        assert.equal(aReconn.autoFitToken, undefined);
        assert.equal(mgr.sendResize(aReconn.sid, 70, 25, { ownerKey: "owner" }).status, 409);

        // B's valid tokenB STILL works!
        bFit = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: tokenB, ownerKey: "owner", write: () => true, end: () => {} });
        assert.equal(bFit.ok, true);
        assert.equal(bFit.fit, true);
        assert.equal(mgr.sendResize(bFit.sid, 90, 32, { ownerKey: "owner" }).ok, true);
        terminals.t1 = { cols: 90, rows: 32, state: "live" };
      } else {
        // B's valid tokenB arrives first and resizes -> stale A arrives second and gets observe/fit_active without fit
        bFit = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: tokenB, ownerKey: "owner", write: () => true, end: () => {} });
        assert.equal(bFit.ok, true);
        assert.equal(bFit.fit, true);
        assert.equal(mgr.sendResize(bFit.sid, 90, 32, { ownerKey: "owner" }).ok, true);
        terminals.t1 = { cols: 90, rows: 32, state: "live" };

        aReconn = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: tokenA, ownerKey: "owner", write: () => true, end: () => {} });
        assert.equal(aReconn.ok, true);
        assert.equal(aReconn.fit, false);
        assert.equal(aReconn.mode, "observe");
        assert.equal(aReconn.observeReason, "fit_active");
        assert.equal(mgr.sendResize(aReconn.sid, 70, 25, { ownerKey: "owner" }).status, 409);
      }
      assert.equal(core.resizesByChannel.size, 1, `${arrivalOrder}/${closeOrder}: only B emitted RESIZE`);

      // Close in both orders and verify clean restore to 200x120
      if (closeOrder === "loser-first") {
        aReconn.detach();
        bFit.detach();
      } else {
        bFit.detach();
        aReconn.detach();
      }
      setTimeout(() => { terminals.t1 = { cols: 200, rows: 120, state: "live" }; }, 25);
      const after = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
      assert.equal(after.ok, true);
      assert.equal(after.mode, "interactive");
      assert.deepEqual([after.cols, after.rows], [200, 120]);
      assert.equal(after.headless, true);
      after.detach();
    }
  }

  // 3. Cross-terminal token, invalid auto param (400), manual fit without auto, orphan TTL cleanup, abort/onOpen error, and 13-viewer burst
  {
    let clock = 50_000;
    const terminals = {
      t1: { cols: 200, rows: 120, state: "live" },
      t2: { cols: 200, rows: 120, state: "live" },
    };
    const core = createFakeCore({ terminals, allowResize: true, initialData: Buffer.from("ok") });
    const mgr = createHerdrAttachManager({
      connect: core.connect,
      now: () => clock,
      coalesceMs: 0,
      keepaliveMs: 0,
      autoFitGrantTtlMs: 5000,
    });
    t.after(() => mgr.closeAll());

    // Invalid auto format or auto without fit=1 -> 400
    assert.equal((await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: "bad-token", write: () => true, end: () => {} })).status, 400);
    assert.equal((await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, autoFitToken: "a".repeat(32), write: () => true, end: () => {} })).status, 400);

    // Token from t1 used on t2 -> rejected (fit:false, zero RESIZE), t1's grant stays intact
    const t1Init = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(t1Init.headless, true);
    const cross = await mgr.openViewer({ id: "hc:t2", mode: "interactive", fit: true, autoFitToken: t1Init.autoFitToken, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(cross.ok, true);
    assert.equal(cross.fit, false);
    assert.equal(mgr.sendResize(cross.sid, 80, 30, { ownerKey: "owner" }).status, 409);
    cross.detach();

    // t1's own token still works!
    t1Init.detach();
    const t1Fit = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: t1Init.autoFitToken, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(t1Fit.fit, true);
    t1Fit.detach();

    // Manual fit (fit: true without autoFitToken) works as before
    const manualFit = await mgr.openViewer({ id: "hc:t2", mode: "interactive", fit: true, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(manualFit.ok, true);
    assert.equal(manualFit.fit, true);
    assert.equal(mgr.sendResize(manualFit.sid, 85, 28, { ownerKey: "owner" }).ok, true);
    manualFit.detach();

    // Orphaned grant memory cleanup after TTL
    const orphan = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} });
    const orphanToken = orphan.autoFitToken;
    orphan.detach();
    assert.equal(mgr.stats().autoFitGrants, 1);
    clock += 5000;
    assert.equal(mgr.stats().autoFitGrants, 0);
    const expiredAttempt = await mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: true, autoFitToken: orphanToken, ownerKey: "owner", write: () => true, end: () => {} });
    assert.equal(expiredAttempt.fit, false);
    expiredAttempt.detach();

    // Abort inside attach reply (499) + throwing onOpen leave zero leaked grants
    let checks = 0;
    const aborted = await mgr.openViewer({
      id: "hc:t1",
      mode: "interactive",
      fit: false,
      ownerKey: "owner",
      write: () => true,
      end: () => {},
      isAborted: () => ++checks === 2,
    });
    assert.equal(aborted.status, 499);
    assert.equal(mgr.stats().autoFitGrants, 0);

    const badOpen = await mgr.openViewer({
      id: "hc:t1",
      mode: "interactive",
      fit: false,
      ownerKey: "owner",
      write: () => true,
      end: () => {},
      onOpen: () => { throw new Error("boom"); },
    });
    assert.equal(badOpen.ok, false);
    assert.equal(mgr.stats().autoFitGrants, 0);

    // 13 concurrent opens -> 12 ok (1 headless:true + token), 1 rejected 429
    const burst = await Promise.all(
      Array.from({ length: 13 }, () =>
        mgr.openViewer({ id: "hc:t1", mode: "interactive", fit: false, ownerKey: "owner", write: () => true, end: () => {} }),
      ),
    );
    const okList = burst.filter((r) => r.ok);
    assert.equal(okList.length, 12);
    assert.equal(burst.filter((r) => !r.ok)[0].status, 429);
    assert.equal(okList.filter((r) => r.headless).length, 1);
    for (const v of okList) v.detach();

    mgr.closeAll();
    assert.equal(mgr.stats().autoFitGrants, 0);
    assert.equal(mgr.stats().timers, 0);
  }
});
