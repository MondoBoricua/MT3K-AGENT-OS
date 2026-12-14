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
  createFrameDecoder,
  createHerdrAttachManager,
  decodeBase64Strict,
  encodeAttachWrite,
  encodeCredit,
  encodeFrame,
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
                      terminal: { cols: tinfo.cols, rows: tinfo.rows, state: "live" },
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
            assert.ok(
              fr.kind === FRAME_KIND.DATA || fr.kind === FRAME_KIND.CREDIT || fr.kind === FRAME_KIND.CLOSE,
              `unexpected outbound kind ${fr.kind}`,
            );
            if (fr.kind === FRAME_KIND.CREDIT) {
              const n = fr.payload.readUInt32LE(0);
              creditsByChannel.set(fr.channel, (creditsByChannel.get(fr.channel) ?? 0) + n);
            } else if (fr.kind === FRAME_KIND.DATA) {
              const arr = inputByChannel.get(fr.channel) ?? [];
              arr.push(Buffer.from(fr.payload));
              inputByChannel.set(fr.channel, arr);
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

  return { connect, transports, calls, sentFrames, creditsByChannel, inputByChannel, closedChannels };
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
