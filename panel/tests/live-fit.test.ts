import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_FIT_MAX_COLS,
  LIVE_FIT_MAX_ROWS,
  LIVE_FIT_MIN_COLS,
  LIVE_FIT_MIN_ROWS,
  LIVE_FIT_MOBILE_FONT_PX,
  buildPaneLivePath,
  canShowLiveFitControl,
  clampLiveFitSize,
  computeLiveFitGrid,
  createDebouncedLiveResize,
  liveFitFontSize,
  sameLiveFitSize,
  shouldDisableFitOnOpen,
  shouldDisableFitOnResizeStatus,
} from "../src/lib/live-fit.ts";
import { initialLiveState, isLiveViewActive, reduceLiveState } from "../src/lib/pane-live.ts";

test("clampLiveFitSize enforces cols 20–300 and rows 8–200 as integers", () => {
  assert.deepEqual(clampLiveFitSize(50, 40), { cols: 50, rows: 40 });
  assert.deepEqual(clampLiveFitSize(50.9, 40.7), { cols: 50, rows: 40 });
  assert.deepEqual(clampLiveFitSize(5, 2), { cols: LIVE_FIT_MIN_COLS, rows: LIVE_FIT_MIN_ROWS });
  assert.deepEqual(clampLiveFitSize(999, 500), { cols: LIVE_FIT_MAX_COLS, rows: LIVE_FIT_MAX_ROWS });
  assert.deepEqual(clampLiveFitSize(NaN, Infinity), { cols: LIVE_FIT_MIN_COLS, rows: LIVE_FIT_MIN_ROWS });
});

test("liveFitFontSize uses constant readable font on narrow viewports and panel font on desktop", () => {
  assert.equal(liveFitFontSize(390, 11), LIVE_FIT_MOBILE_FONT_PX);
  assert.equal(liveFitFontSize(390, 18), LIVE_FIT_MOBILE_FONT_PX);
  assert.equal(liveFitFontSize(639, 16), LIVE_FIT_MOBILE_FONT_PX);
  assert.equal(liveFitFontSize(640, 15), 15);
  assert.equal(liveFitFontSize(1440, 14), 14);
  assert.equal(liveFitFontSize(1440, 0), LIVE_FIT_MOBILE_FONT_PX);
});

test("computeLiveFitGrid calculates clamped grid from container dimensions and cell metrics", () => {
  // Narrow phone container (366x520 px inside padding) at 13 px:
  // cols = floor(366 / (13 * 0.62)) = floor(45.40) = 45
  // rows = floor(520 / (13 * 1.22)) = floor(32.78) = 32
  assert.deepEqual(computeLiveFitGrid({ availW: 366, availH: 520, fontPx: 13 }), { cols: 45, rows: 32 });

  // Custom measured font metrics
  assert.deepEqual(
    computeLiveFitGrid({ availW: 800, availH: 480, fontPx: 14, charRatio: 0.6, lineRatio: 1.2 }),
    { cols: 95, rows: 28 },
  );

  // Tiny container clamps to min; giant container clamps to max
  assert.deepEqual(computeLiveFitGrid({ availW: 50, availH: 40, fontPx: 13 }), { cols: 20, rows: 8 });
  assert.deepEqual(computeLiveFitGrid({ availW: 9000, availH: 9000, fontPx: 12 }), { cols: 300, rows: 200 });

  // Invalid inputs return null
  assert.equal(computeLiveFitGrid({ availW: 0, availH: 500, fontPx: 13 }), null);
  assert.equal(computeLiveFitGrid({ availW: 500, availH: -1, fontPx: 13 }), null);
  assert.equal(computeLiveFitGrid({ availW: 500, availH: 500, fontPx: 0 }), null);
});

test("canShowLiveFitControl requires local hc live + canType + interactive mode and avoids reconnect flicker", () => {
  const base = {
    liveEligible: true,
    liveActive: true,
    liveStatus: "open" as const,
    liveMode: "interactive" as const,
    canType: true,
    fitActive: false,
  };
  assert.equal(canShowLiveFitControl(base), true);
  assert.equal(canShowLiveFitControl({ ...base, liveEligible: false }), false);
  assert.equal(canShowLiveFitControl({ ...base, canType: false }), false);
  assert.equal(canShowLiveFitControl({ ...base, liveMode: "observe" }), false);
  assert.equal(canShowLiveFitControl({ ...base, liveMode: "observe", observeReason: "fit_active" }), true);
  assert.equal(canShowLiveFitControl({ ...base, liveMode: "observe", observeReason: "fit_restoring" }), true);
  assert.equal(canShowLiveFitControl({ ...base, liveStatus: "fallback" }), false);
  assert.equal(canShowLiveFitControl({ ...base, liveStatus: "ended" }), false);
  assert.equal(canShowLiveFitControl({ ...base, liveActive: false, liveStatus: "connecting" }), false);
  assert.equal(canShowLiveFitControl({ ...base, liveActive: false, liveStatus: "connecting", fitActive: true }), true);
});

test("shouldDisableFitOnResizeStatus turns off fit only on 403/404/409", () => {
  for (const code of [403, 404, 409]) {
    assert.equal(shouldDisableFitOnResizeStatus(code), true);
  }
  for (const code of [200, 400, 429, 500, null, undefined]) {
    assert.equal(shouldDisableFitOnResizeStatus(code), false);
  }
});

test("activating fit from an already-open normal stream keeps fit active across connecting, puts fit=1 in URL, and only disables if the new fit open rejects", () => {
  // 1. Existing normal stream is already open with fit=false
  let state = reduceLiveState(initialLiveState(), { type: "start", mode: "interactive" });
  state = reduceLiveState(state, { type: "open", sid: "old-sid", cols: 200, rows: 120, mode: "interactive", fit: false });
  state = reduceLiveState(state, { type: "paint" });
  assert.equal(isLiveViewActive(true, state), true);

  // 2. User activates fit while previous state is still open/fit:false -> must NOT disable fit on stale open
  assert.equal(shouldDisableFitOnOpen({ requestedFit: false, openedFit: false, openedMode: "interactive" }), false);

  // 3. New stream URL carries fit=1 (and never cols/rows)
  const url = buildPaneLivePath({ paneId: "hc:t1", mode: "interactive", images: true, fit: true });
  assert.equal(url, "/api/pane-live?id=hc%3At1&mode=interactive&images=1&fit=1");
  assert.equal(buildPaneLivePath({ paneId: "hc:t1", mode: "observe", images: true, fit: true }), "/api/pane-live?id=hc%3At1&mode=observe&images=1");

  // 4. Transition to connecting preserves live view and control stays active
  state = reduceLiveState(state, { type: "start", mode: "interactive", preserveLive: true });
  assert.equal(state.status, "connecting");
  assert.equal(isLiveViewActive(true, state), true);
  assert.equal(
    canShowLiveFitControl({
      liveEligible: true,
      liveActive: true,
      liveStatus: state.status,
      liveMode: state.mode,
      observeReason: state.observeReason,
      canType: true,
      fitActive: true,
    }),
    true,
  );

  // 5. New open confirms fit=true -> stays active; only a rejected fit open turns it off
  assert.equal(shouldDisableFitOnOpen({ requestedFit: true, openedFit: true, openedMode: "interactive" }), false);
  assert.equal(shouldDisableFitOnOpen({ requestedFit: true, openedFit: false, openedMode: "interactive" }), true);
  assert.equal(shouldDisableFitOnOpen({ requestedFit: true, openedFit: true, openedMode: "observe" }), true);
});

test("createDebouncedLiveResize coalesces rapid bursts, skips redundant sends, and honors cancel/flush", () => {
  const sent: Array<{ cols: number; rows: number }> = [];
  const timers = new Map<number, () => void>();
  let nextId = 1;

  const debouncer = createDebouncedLiveResize((sz) => sent.push(sz), {
    delayMs: 180,
    setTimer: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      timers.delete(id as unknown as number);
    },
  });

  debouncer.setLastSent({ cols: 50, rows: 40 });
  assert.equal(sameLiveFitSize({ cols: 50, rows: 40 }, { cols: 50, rows: 40 }), true);
  assert.equal(sameLiveFitSize({ cols: 50, rows: 40 }, { cols: 50, rows: 41 }), false);

  // Same size as open -> does not arm a timer
  debouncer.schedule({ cols: 50, rows: 40 });
  assert.equal(timers.size, 0);

  // Burst during rotation -> only last value survives
  debouncer.schedule({ cols: 60, rows: 35 });
  debouncer.schedule({ cols: 72, rows: 28 });
  debouncer.schedule({ cols: 84, rows: 24 });
  assert.equal(timers.size, 1);
  assert.equal(sent.length, 0);

  // Fire timer -> sends last value once
  for (const fn of [...timers.values()]) fn();
  timers.clear();
  assert.deepEqual(sent, [{ cols: 84, rows: 24 }]);

  // Bounce away then back to lastSent before debounce fires -> cancels cleanly
  debouncer.schedule({ cols: 70, rows: 24 });
  assert.equal(timers.size, 1);
  debouncer.schedule({ cols: 84, rows: 24 });
  assert.equal(timers.size, 0);

  // Cancel drops pending resize
  debouncer.schedule({ cols: 90, rows: 30 });
  debouncer.cancel();
  assert.equal(timers.size, 0);
  assert.deepEqual(sent, [{ cols: 84, rows: 24 }]);

  // Flush clamps out-of-range dimensions and commits immediately
  debouncer.schedule({ cols: 999, rows: 2 });
  debouncer.flush();
  assert.deepEqual(sent, [
    { cols: 84, rows: 24 },
    { cols: 300, rows: 8 },
  ]);
});
