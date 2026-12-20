import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_DEFAULT_COLS,
  LIVE_DEFAULT_ROWS,
  LIVE_MIN_FONT_DESKTOP,
  LIVE_MIN_FONT_MOBILE,
  computeLiveFontSize,
  createLiveByteChannel,
  createNamedSseParser,
  decodeBase64ToBytes,
  encodeLatin1ToBase64,
  initialLiveState,
  isLiveViewActive,
  isLocalHcPaneId,
  isTerminalMouseReport,
  liveMinFontPx,
  observeLiveTouchMove,
  observeWheelAction,
  touchPixelsToScrollLines,
  reduceLiveState,
  shouldShowLiveFallback,
  shouldUseHerdrLive,
} from "../src/lib/pane-live.ts";

test("isLocalHcPaneId and shouldUseHerdrLive accept only local hc: panes with xterm + live enabled", () => {
  assert.equal(isLocalHcPaneId("hc:t1"), true);
  assert.equal(isLocalHcPaneId("hc:t42a"), true);
  assert.equal(isLocalHcPaneId("hc:t1", "remote"), false);
  assert.equal(isLocalHcPaneId("h9:w1:p3"), false);
  assert.equal(isLocalHcPaneId("%1"), false);
  assert.equal(isLocalHcPaneId("acp:c-1234"), false);

  const base = {
    paneId: "hc:t9",
    host: undefined,
    allowLive: true,
    serverLive: true,
    userEnabled: true,
    renderer: "xterm" as const,
    fallback: false,
  };
  assert.equal(shouldUseHerdrLive(base), true);
  assert.equal(shouldUseHerdrLive({ ...base, allowLive: false }), false);
  assert.equal(shouldUseHerdrLive({ ...base, serverLive: false }), false);
  assert.equal(shouldUseHerdrLive({ ...base, userEnabled: false }), false);
  assert.equal(shouldUseHerdrLive({ ...base, renderer: "html" }), false);
  assert.equal(shouldUseHerdrLive({ ...base, fallback: true }), false);
  assert.equal(shouldUseHerdrLive({ ...base, host: "o2" }), false);
  assert.equal(shouldUseHerdrLive({ ...base, paneId: "h9:w1:p2" }), false);
});

test("base64 helpers round-trip raw terminal bytes including high bytes", () => {
  const b64 = encodeLatin1ToBase64("\x1b[<64;20;5M");
  assert.equal(new TextDecoder().decode(decodeBase64ToBytes(b64)), "\x1b[<64;20;5M");

  const hi = encodeLatin1ToBase64("\x1b[M\x60\x30\x25");
  assert.deepEqual(Array.from(decodeBase64ToBytes(hi)), [0x1b, 0x5b, 0x4d, 0x60, 0x30, 0x25]);
});

test("isTerminalMouseReport allows SGR and X10 mouse reports only (drops URXVT and blocks keyboard/mixed)", () => {
  assert.equal(isTerminalMouseReport("\x1b[<64;20;5M"), true);
  assert.equal(isTerminalMouseReport("\x1b[<65;20;5M\x1b[<65;20;5M"), true);
  assert.equal(isTerminalMouseReport("\x1b[<0;12;3m"), true);
  assert.equal(isTerminalMouseReport("\x1b[M !#"), true);

  for (const key of [
    "a",
    "hello",
    "\r",
    "\n",
    "\x03",
    "\x1b",
    "\x1b[A",
    "\x1b[5~",
    "\x1b[1000;1;1M", // URXVT rejected (Frontend 5)
    "\x1b[27;1;1M",   // URXVT rejected (Frontend 5)
    "\x1b[64;10;5M",  // URXVT rejected (Frontend 5)
    "\x1b[<64;0;5M",  // invalid zero coord
    "\x1b[<64;20;5M\x1b[3~",
    "\x1b[<64;1;1Ma",
    "\x1b[M !",       // truncated X10
    "",
  ]) {
    assert.equal(isTerminalMouseReport(key), false, `must reject: ${JSON.stringify(key)}`);
  }
});

test("reduceLiveState & UI predicates: snapshot stays active while connecting/unpainted, live only on open+paint, ended & fallback return to snapshot", () => {
  let st = initialLiveState();
  assert.deepEqual([st.status, st.hasPaint, st.cols, st.rows], ["idle", false, LIVE_DEFAULT_COLS, LIVE_DEFAULT_ROWS]);
  assert.equal(isLiveViewActive(true, st), false);
  assert.equal(shouldShowLiveFallback(true, st), false);

  // Connecting: keep snapshot stream visible (no blank pane)
  st = reduceLiveState(st, { type: "start", mode: "interactive" });
  assert.equal(st.status, "connecting");
  assert.equal(isLiveViewActive(true, st), false);
  assert.equal(shouldShowLiveFallback(true, st), false);

  // Open before first paint: still snapshot until first paint lands
  st = reduceLiveState(st, { type: "open", sid: "s1", cols: 140, rows: 45, mode: "interactive" });
  assert.equal(st.status, "open");
  assert.equal(st.hasPaint, false);
  assert.equal(isLiveViewActive(true, st), false);

  // First paint arrives: switch to live
  st = reduceLiveState(st, { type: "paint" });
  assert.equal(st.hasPaint, true);
  assert.equal(isLiveViewActive(true, st), true);
  assert.equal(isLiveViewActive(false, st), false);

  st = reduceLiveState(st, { type: "resize", cols: 100, rows: 30 });
  assert.deepEqual([st.cols, st.rows], [100, 30]);

  // Transport drop -> fallback (returns to snapshot + shows hint)
  const fb = reduceLiveState(st, { type: "close", reason: "core_disconnected", terminalEnded: false });
  assert.equal(fb.status, "fallback");
  assert.equal(fb.sid, null);
  assert.equal(isLiveViewActive(true, fb), false);
  assert.equal(shouldShowLiveFallback(true, fb), true);

  // Terminal exited -> ended (returns to snapshot like gone pane, WITHOUT "en vivo no disponible" hint)
  const ended = reduceLiveState(st, { type: "close", reason: "exited", terminalEnded: true });
  assert.equal(ended.status, "ended");
  assert.equal(ended.sid, null);
  assert.equal(isLiveViewActive(true, ended), false);
  assert.equal(shouldShowLiveFallback(true, ended), false);
});

test("reduceLiveState preserveLive keeps live view mounted across fit reconnect without flashing snapshot", () => {
  // Initial idle/fallback cannot preserve live view before a paint exists
  let st = reduceLiveState(initialLiveState(), { type: "start", mode: "interactive", preserveLive: true });
  assert.equal(st.preservingLive, false);
  assert.equal(isLiveViewActive(true, st), false);

  // Reach open + painted state
  st = reduceLiveState(st, { type: "open", sid: "s1", cols: 200, rows: 120, mode: "interactive", fit: false });
  st = reduceLiveState(st, { type: "paint" });
  assert.equal(isLiveViewActive(true, st), true);

  // Reconnect for fit toggle: stays live-active while connecting and during unpainted open
  st = reduceLiveState(st, { type: "start", mode: "interactive", preserveLive: true });
  assert.equal(st.status, "connecting");
  assert.equal(st.preservingLive, true);
  assert.deepEqual([st.cols, st.rows], [200, 120]);
  assert.equal(isLiveViewActive(true, st), true, "must not flash back to snapshot while reconnecting");
  assert.equal(isLiveViewActive(false, st), false);

  st = reduceLiveState(st, { type: "open", sid: "s2", cols: 200, rows: 120, mode: "interactive", fit: true });
  assert.equal(st.status, "open");
  assert.equal(st.fit, true);
  assert.equal(st.hasPaint, false);
  assert.equal(st.preservingLive, true);
  assert.equal(isLiveViewActive(true, st), true);

  st = reduceLiveState(st, { type: "paint" });
  assert.equal(st.hasPaint, true);
  assert.equal(st.preservingLive, false);
  assert.equal(isLiveViewActive(true, st), true);

  // If a preserved reconnect fails with error or non-terminal close, it still falls back cleanly
  const reconn = reduceLiveState(st, { type: "start", mode: "interactive", preserveLive: true });
  assert.equal(isLiveViewActive(true, reconn), true);
  const failed = reduceLiveState(reconn, { type: "error", reason: "network_error" });
  assert.equal(failed.preservingLive, false);
  assert.equal(failed.status, "fallback");
  assert.equal(isLiveViewActive(true, failed), false);
  assert.equal(shouldShowLiveFallback(true, failed), true);
});

test("createNamedSseParser handles split named events, comments, and CRLF", () => {
  const got: Array<{ event: string; data: string }> = [];
  const parser = createNamedSseParser((event, data) => got.push({ event, data }));
  parser.push(": keepalive\r\n\r\nevent: open\r\nda");
  parser.push('ta: {"sid":"abc"}\r\n\r\nevent: data\ndata: {"b64":"QQ=="}\n\n');
  assert.deepEqual(got, [
    { event: "open", data: '{"sid":"abc"}' },
    { event: "data", data: '{"b64":"QQ=="}' },
  ]);
});

test("createLiveByteChannel coalesces consecutive queued resizes without flicker and applies kitty filter", () => {
  const ch = createLiveByteChannel({ maxQueuedBytes: 64, blankKittyPlaceholders: true });
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // Two resizes before any data collapse into one (125x42) with no transient 120x40 or initial 130x50 flicker
  ch.pushResize(120, 40);
  ch.pushResize(125, 42);
  ch.pushRaw(enc.encode("A\u{10EEEE}\u0305B"));
  ch.pushResize(130, 50);
  ch.pushRaw(enc.encode("CD"));

  const ops: string[] = [];
  const detach = ch.attach({
    write: (b) => ops.push(`W:${dec.decode(b)}`),
    resize: (c, r) => ops.push(`R:${c}x${r}`),
    reset: () => ops.push("RESET"),
  });
  assert.deepEqual(ops, ["R:125x42", "W:A B", "R:130x50", "W:CD"]);

  ch.pushRaw(enc.encode("EF"));
  assert.equal(ops[ops.length - 1], "W:EF");
  detach();
});

test("createLiveByteChannel queues image events before attach and toggles placeholder blanking dynamically", () => {
  const ch = createLiveByteChannel({ maxQueuedBytes: 4096, blankKittyPlaceholders: true });
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  ch.setBlankPlaceholders(false);
  ch.pushImage({ id: 7, hash: "abc", cols: 6, rows: 4, pngB64: "AAAA" });
  ch.pushRaw(enc.encode("X\u{10EEEE}\u0305\u0305Y"));

  const ops: string[] = [];
  const detach = ch.attach({
    write: (b) => ops.push(`W:${dec.decode(b)}`),
    resize: (c, r) => ops.push(`R:${c}x${r}`),
    image: (ev) => ops.push(ev.paused ? "IMG:PAUSED" : `IMG:${ev.id}:${ev.hash}`),
    reset: () => ops.push("RESET"),
  });
  assert.deepEqual(ops, ["R:80x24", "IMG:7:abc", "W:X\u{10EEEE}\u0305\u0305Y"]);

  ch.pushImage({ paused: true });
  assert.equal(ops[ops.length - 1], "IMG:PAUSED");

  ch.setBlankPlaceholders(true);
  ch.pushRaw(enc.encode("Z\u{10EEEE}\u0305W"));
  assert.equal(ops[ops.length - 1], "W:Z W");
  detach();
});

test("computeLiveFontSize fits cols×rows in both axes, caps at A−/A+ maxFontPx, and floors at 8px desktop / 7px mobile", () => {
  assert.equal(liveMinFontPx(1440), LIVE_MIN_FONT_DESKTOP);
  assert.equal(liveMinFontPx(640), LIVE_MIN_FONT_DESKTOP);
  assert.equal(liveMinFontPx(390), LIVE_MIN_FONT_MOBILE);

  // Typical desktop Spaces container (900x600) with a 120x45 full-screen TUI:
  // byW = 900 / (120 * 0.62) = 12.09 -> 12; byH = 600 / (45 * 1.22) = 10.92 -> 10.5
  const fitted = computeLiveFontSize({
    availW: 900,
    availH: 600,
    cols: 120,
    rows: 45,
    maxFontPx: 13,
    minFontPx: LIVE_MIN_FONT_DESKTOP,
  });
  assert.equal(fitted, 10.5);

  // A+ (raising maxFontPx to 18) cannot cause clipping — stays at 10.5
  const bumpedUp = computeLiveFontSize({
    availW: 900,
    availH: 600,
    cols: 120,
    rows: 45,
    maxFontPx: 18,
    minFontPx: LIVE_MIN_FONT_DESKTOP,
  });
  assert.equal(bumpedUp, 10.5);

  // A− (lowering maxFontPx to 9) shrinks below fitted size
  const bumpedDown = computeLiveFontSize({
    availW: 900,
    availH: 600,
    cols: 120,
    rows: 45,
    maxFontPx: 9,
    minFontPx: LIVE_MIN_FONT_DESKTOP,
  });
  assert.equal(bumpedDown, 9);

  // Huge headless terminal (200x120) hits readable floor (8 desktop / 7 mobile)
  assert.equal(
    computeLiveFontSize({ availW: 900, availH: 600, cols: 200, rows: 120, maxFontPx: 13, minFontPx: LIVE_MIN_FONT_DESKTOP }),
    LIVE_MIN_FONT_DESKTOP,
  );
  assert.equal(
    computeLiveFontSize({ availW: 366, availH: 560, cols: 120, rows: 40, maxFontPx: 13, minFontPx: LIVE_MIN_FONT_MOBILE }),
    LIVE_MIN_FONT_MOBILE,
  );
});

test("observeLiveTouchMove prioritizes xterm scrollback over wrapper vertical pan and supports horizontal pan", () => {
  assert.equal(
    observeLiveTouchMove({
      deltaX: 0,
      deltaY: -18,
      baseY: 200,
      viewportY: 120,
      wrapCanScrollVertically: true,
      wrapCanScrollHorizontally: false,
    }),
    "xterm-scroll",
  );
  assert.equal(
    observeLiveTouchMove({
      deltaX: 0,
      deltaY: -18,
      baseY: 200,
      viewportY: 0,
      wrapCanScrollVertically: true,
      wrapCanScrollHorizontally: false,
    }),
    "wrap-vertical",
  );
  assert.equal(
    observeLiveTouchMove({
      deltaX: -24,
      deltaY: -4,
      baseY: 0,
      viewportY: 0,
      wrapCanScrollVertically: false,
      wrapCanScrollHorizontally: true,
    }),
    "wrap-horizontal",
  );
  assert.equal(touchPixelsToScrollLines(32, 16), 2);
  assert.equal(touchPixelsToScrollLines(-32, 16), -2);
});

test("observeWheelAction handles both scrollback (baseY > 0) and alternate screen (baseY === 0) without posting input", () => {
  // Interactive or no mouse tracking -> passthrough
  assert.equal(
    observeWheelAction({ interactive: true, mouseTracking: true, baseY: 100, viewportY: 100, deltaY: -120, wrapCanScrollVertically: false }),
    "passthrough",
  );
  assert.equal(
    observeWheelAction({ interactive: false, mouseTracking: false, baseY: 100, viewportY: 100, deltaY: -120, wrapCanScrollVertically: false }),
    "passthrough",
  );

  // Observe + mouse tracking + scrollback available -> xterm-scroll
  assert.equal(
    observeWheelAction({ interactive: false, mouseTracking: true, baseY: 100, viewportY: 100, deltaY: -120, wrapCanScrollVertically: true }),
    "xterm-scroll",
  );
  // Observe + mouse tracking + at top edge of xterm scrollback while wrapper can scroll -> wrap-scroll
  assert.equal(
    observeWheelAction({ interactive: false, mouseTracking: true, baseY: 100, viewportY: 0, deltaY: -120, wrapCanScrollVertically: true }),
    "wrap-scroll",
  );
  // Observe + mouse tracking + alternate screen (baseY === 0) fitting in wrapper -> xterm-scroll (intercepted, never falls through)
  assert.equal(
    observeWheelAction({ interactive: false, mouseTracking: true, baseY: 0, viewportY: 0, deltaY: -120, wrapCanScrollVertically: false }),
    "xterm-scroll",
  );
  // Observe + mouse tracking + alternate screen (baseY === 0) overflowing wrapper -> wrap-scroll
  assert.equal(
    observeWheelAction({ interactive: false, mouseTracking: true, baseY: 0, viewportY: 0, deltaY: -120, wrapCanScrollVertically: true }),
    "wrap-scroll",
  );
});

test("Herdr addresses allow one to eight lowercase alphanumeric characters", () => {
  const accepted = ["t1cq", "t1b0", "t3", "ta", "tab12cd34"];
  const rejected = ["T1", "t", "t-1", "-t1", "t1_2", "t123456789", "t1/2", "box/t1", "tA"];
  for (const address of accepted) assert.equal(isLocalHcPaneId("hc:" + address), true);
  for (const address of rejected) assert.equal(isLocalHcPaneId("hc:" + address), false);
});
