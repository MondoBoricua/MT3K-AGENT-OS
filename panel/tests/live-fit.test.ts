import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_FIT_MAX_COLS,
  LIVE_FIT_MAX_ROWS,
  LIVE_FIT_MIN_COLS,
  LIVE_FIT_MIN_ROWS,
  LIVE_FIT_MOBILE_FONT_PX,
  LIVE_HEADLESS_COLS,
  LIVE_HEADLESS_ROWS,
  applyLiveFitStreamOpen,
  buildPaneLivePath,
  canShowLiveFitControl,
  clampLiveFitSize,
  computeLiveFitGrid,
  createAutoFitOptOutStore,
  createDebouncedLiveResize,
  initialLiveFitSession,
  isHeadlessTerminalSize,
  isLiveFitSessionActive,
  isValidAutoFitToken,
  liveFitFontSize,
  reconcileLiveFitSession,
  rejectLiveFitSession,
  sameLiveFitSize,
  shouldAutoFit,
  shouldAutoFitOnNarrowViewport,
  shouldDisableFitOnOpen,
  shouldDisableFitOnResizeStatus,
  toggleLiveFitSession,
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

  // 3. New stream URL carries fit=1 (and never cols/rows); auto=<token> is added only when a valid autoFitToken is present
  const tok = "0123456789abcdef0123456789abcdef";
  const url = buildPaneLivePath({ paneId: "hc:t1", mode: "interactive", images: true, fit: true });
  assert.equal(url, "/api/pane-live?id=hc%3At1&mode=interactive&images=1&fit=1");
  assert.equal(
    buildPaneLivePath({ paneId: "hc:t1", mode: "interactive", images: true, fit: true, autoFitToken: tok }),
    `/api/pane-live?id=hc%3At1&mode=interactive&images=1&fit=1&auto=${tok}`,
  );
  assert.equal(
    buildPaneLivePath({ paneId: "hc:t1", mode: "interactive", images: true, fit: false, autoFitToken: tok }),
    "/api/pane-live?id=hc%3At1&mode=interactive&images=1",
  );
  assert.equal(buildPaneLivePath({ paneId: "hc:t1", mode: "observe", images: true, fit: true, autoFitToken: tok }), "/api/pane-live?id=hc%3At1&mode=observe&images=1");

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

test("shouldAutoFit activates only for interactive unwatched headless terminals with a valid autoFitToken when canType and not opted out", () => {
  assert.equal(LIVE_HEADLESS_COLS, 200);
  assert.equal(LIVE_HEADLESS_ROWS, 120);
  assert.equal(isHeadlessTerminalSize(200, 120), true);
  assert.equal(isHeadlessTerminalSize(120, 40), false);
  const validToken = "a".repeat(32);
  assert.equal(isValidAutoFitToken(validToken), true);
  assert.equal(isValidAutoFitToken("short"), false);
  assert.equal(isValidAutoFitToken(null), false);

  const base = {
    cols: LIVE_HEADLESS_COLS,
    rows: LIVE_HEADLESS_ROWS,
    headless: true as boolean | null | undefined,
    autoFitToken: validToken as string | null | undefined,
    mode: "interactive" as const,
    fit: false,
    observeReason: null as string | null,
    canType: true,
    userOptedOut: false,
  };

  // Explicit headless=true + valid autoFitToken from server -> auto-fit
  assert.equal(shouldAutoFit(base), true);
  // Old server without autoFitToken -> never auto-fit (manual toggle stays available)
  assert.equal(shouldAutoFit({ ...base, autoFitToken: undefined }), false);
  assert.equal(shouldAutoFit({ ...base, autoFitToken: null }), false);
  assert.equal(shouldAutoFit({ ...base, autoFitToken: "invalid-token" }), false);
  // Explicit headless=false from server wins even if 200x120
  assert.equal(shouldAutoFit({ ...base, headless: false }), false);
  // Non-headless terminal -> never steal
  assert.equal(shouldAutoFit({ ...base, cols: 120, rows: 40, headless: false }), false);
  // Read-only viewer -> never auto-fit
  assert.equal(shouldAutoFit({ ...base, canType: false }), false);
  // Already opened with fit=true (reconnect after enabling fit) -> do not re-trigger
  assert.equal(shouldAutoFit({ ...base, fit: true }), false);
  // Coordinated observe (another tile/sheet owns fit) -> never auto-fit
  assert.equal(shouldAutoFit({ ...base, mode: "observe", observeReason: "fit_active" }), false);
  assert.equal(shouldAutoFit({ ...base, mode: "observe", observeReason: "fit_restoring" }), false);
  assert.equal(shouldAutoFit({ ...base, mode: "observe", observeReason: null }), false);
  // User manually turned off fit for this terminal -> respect opt-out
  assert.equal(shouldAutoFit({ ...base, userOptedOut: true }), false);
});

test("createAutoFitOptOutStore remembers opt-out per terminal in memory until cleared or reset", () => {
  const store = createAutoFitOptOutStore();
  assert.equal(store.isOptedOut("|hc:t1"), false);
  assert.equal(store.isOptedOut(null), false);
  assert.equal(store.isOptedOut(""), false);

  store.optOut("|hc:t1");
  assert.equal(store.isOptedOut("|hc:t1"), true);
  assert.equal(store.isOptedOut("|hc:t2"), false);

  // Clearing opt-out (e.g. user manually enables fit again) re-allows auto-fit
  store.clearOptOut("|hc:t1");
  assert.equal(store.isOptedOut("|hc:t1"), false);

  store.optOut("|hc:t1");
  store.optOut("|hc:t2");
  store.reset();
  assert.equal(store.isOptedOut("|hc:t1"), false);
  assert.equal(store.isOptedOut("|hc:t2"), false);
});

test("auto-fit reconnect sequence: activates once with token, stays active on fit=1 open, stops on opt-out, and never loops on fit_active", () => {
  const optOut = createAutoFitOptOutStore();
  const key = "|hc:t7";
  const token = "b".repeat(32);

  // 1. Initial open (headless 200x120, fit: false, valid token) -> triggers auto-fit
  assert.equal(
    shouldAutoFit({
      cols: 200,
      rows: 120,
      headless: true,
      autoFitToken: token,
      mode: "interactive",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: optOut.isOptedOut(key),
    }),
    true,
  );

  // 2. Reconnect with fit=1 confirms fit: true -> neither disables nor re-triggers auto-fit
  assert.equal(shouldDisableFitOnOpen({ requestedFit: true, openedFit: true, openedMode: "interactive" }), false);
  assert.equal(
    shouldAutoFit({
      cols: 200,
      rows: 120,
      headless: true,
      autoFitToken: token,
      mode: "interactive",
      fit: true,
      observeReason: null,
      canType: true,
      userOptedOut: optOut.isOptedOut(key),
    }),
    false,
  );

  // 3. Second viewer (e.g. sheet opened over tile) gets observe/fit_active -> does NOT auto-fit
  assert.equal(
    shouldAutoFit({
      cols: 88,
      rows: 32,
      headless: false,
      autoFitToken: null,
      mode: "observe",
      fit: false,
      observeReason: "fit_active",
      canType: true,
      userOptedOut: optOut.isOptedOut(key),
    }),
    false,
  );

  // 4. User clicks toggle OFF -> opt-out recorded; reconnect back to headless 200x120 does NOT re-enable
  optOut.optOut(key);
  assert.equal(
    shouldAutoFit({
      cols: 200,
      rows: 120,
      headless: true,
      autoFitToken: token,
      mode: "interactive",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: optOut.isOptedOut(key),
    }),
    false,
  );
});

test("single-source-of-truth fit session: auto-fit carries token, manual toggle omits auto, rejection clears fit without opt-out, and session switch re-enables auto-fit", () => {
  const optOut = createAutoFitOptOutStore();
  const tokA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tokB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const tokC = "cccccccccccccccccccccccccccccccc";
  const headlessOpen = (autoFitToken: string | null) => ({
    cols: 200,
    rows: 120,
    headless: true,
    autoFitToken,
    mode: "interactive" as const,
    fit: false,
    observeReason: null,
    requestedFit: false,
  });

  // 0. Old server without autoFitToken -> never auto-fits; manual toggle still works without auto token
  const ctxA = { resetKey: "|hc:t1|1", terminalKey: "|hc:t1", liveEligible: true, canType: true, narrowViewport: false };
  let state = initialLiveFitSession(ctxA.resetKey);
  state = applyLiveFitStreamOpen(state, ctxA, headlessOpen(null), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxA), false);
  state = toggleLiveFitSession(state, ctxA, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxA), true);
  assert.equal(state.autoFitToken, null, "manual fit must not carry autoFitToken");
  state = initialLiveFitSession(ctxA.resetKey);

  // 1. Open headless terminal A with valid token -> auto-fit turns active with token
  state = applyLiveFitStreamOpen(state, ctxA, headlessOpen(tokA), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxA), true);
  assert.equal(state.autoFitToken, tokA);

  // Reconnect with fit=1 on A keeps active without toggling off
  state = applyLiveFitStreamOpen(state, ctxA, { ...headlessOpen(null), fit: true, requestedFit: true }, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxA), true);

  // 2. Switch to another headless terminal B in the same sheet (resetKey changes)
  const ctxB = { resetKey: "|hc:t2|1", terminalKey: "|hc:t2", liveEligible: true, canType: true, narrowViewport: false };
  assert.equal(isLiveFitSessionActive(state, ctxB), false);
  state = applyLiveFitStreamOpen(state, ctxB, headlessOpen(tokB), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxB), true);
  assert.equal(state.autoFitToken, tokB);
  assert.equal(state.key, ctxB.resetKey);

  // 3. Lose live eligibility on B, then become eligible again
  const ctxBIneligible = { ...ctxB, liveEligible: false };
  assert.equal(isLiveFitSessionActive(state, ctxBIneligible), false);
  state = reconcileLiveFitSession(state, ctxBIneligible);
  assert.equal(state.active, false);
  assert.equal(state.autoFitToken, null);

  state = applyLiveFitStreamOpen(state, ctxB, headlessOpen(tokB), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxB), true);

  // 4. Stale/rejected auto-fit reconnect on B turns fit OFF without loop and WITHOUT marking opt-out
  state = rejectLiveFitSession(state, ctxB);
  assert.equal(isLiveFitSessionActive(state, ctxB), false);
  assert.equal(state.autoFitToken, null);
  assert.equal(optOut.isOptedOut(ctxB.terminalKey), false, "rejected auto-fit must NOT mark user opt-out");
  state = applyLiveFitStreamOpen(state, ctxB, headlessOpen(tokB), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxB), false, "rejected resetKey must not loop");

  // Switching to C still auto-fits C
  const ctxC = { resetKey: "|hc:t3|1", terminalKey: "|hc:t3", liveEligible: true, canType: true, narrowViewport: false };
  state = applyLiveFitStreamOpen(state, ctxC, headlessOpen(tokC), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxC), true);
  assert.equal(state.autoFitToken, tokC);

  // 5. Manual toggle OFF on C records opt-out; reopening C stays off, while manual toggle ON omits autoFitToken
  state = toggleLiveFitSession(state, ctxC, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxC), false);
  assert.equal(optOut.isOptedOut(ctxC.terminalKey), true);
  state = applyLiveFitStreamOpen(state, ctxC, headlessOpen(tokC), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxC), false);

  const ctxCReturn = { resetKey: "|hc:t3|0", terminalKey: "|hc:t3", liveEligible: true, canType: true, narrowViewport: false };
  state = reconcileLiveFitSession(state, ctxCReturn);
  state = applyLiveFitStreamOpen(state, ctxC, headlessOpen(tokC), optOut);
  assert.equal(isLiveFitSessionActive(state, ctxC), false, "opt-out persists across fullscreen toggles");

  state = toggleLiveFitSession(state, ctxC, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxC), true);
  assert.equal(state.autoFitToken, null, "manual re-enable must not send auto token");
});

test("shouldAutoFitOnNarrowViewport and applyLiveFitStreamOpen on narrow viewports", () => {
  const optOut = createAutoFitOptOutStore();
  const key = "|hc:mobile";
  const token = "d".repeat(32);
  const ctxNarrow = { resetKey: `${key}|1`, terminalKey: key, liveEligible: true, canType: true, narrowViewport: true };
  const ctxWide = { ...ctxNarrow, narrowViewport: false };
  const interactiveOpenNoFit = {
    cols: 120,
    rows: 40,
    headless: false,
    autoFitToken: null,
    mode: "interactive" as const,
    fit: false,
    observeReason: null,
    requestedFit: false,
  };

  assert.equal(
    shouldAutoFitOnNarrowViewport({
      narrowViewport: true,
      mode: "interactive",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: false,
    }),
    true,
  );
  assert.equal(
    shouldAutoFitOnNarrowViewport({
      narrowViewport: true,
      mode: "interactive",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoFitOnNarrowViewport({
      narrowViewport: true,
      mode: "interactive",
      fit: false,
      observeReason: "fit_active",
      canType: true,
      userOptedOut: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoFitOnNarrowViewport({
      narrowViewport: true,
      mode: "observe",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoFitOnNarrowViewport({
      narrowViewport: false,
      mode: "interactive",
      fit: false,
      observeReason: null,
      canType: true,
      userOptedOut: false,
    }),
    false,
  );

  let state = initialLiveFitSession(ctxNarrow.resetKey);
  state = applyLiveFitStreamOpen(state, ctxNarrow, interactiveOpenNoFit, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxNarrow), true);
  assert.equal(state.autoFitToken, null, "narrow manual auto-fit must not carry token");

  state = initialLiveFitSession(ctxNarrow.resetKey);
  optOut.optOut(key);
  state = applyLiveFitStreamOpen(state, ctxNarrow, interactiveOpenNoFit, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxNarrow), false, "narrow respects user opt-out");

  state = initialLiveFitSession(ctxNarrow.resetKey);
  optOut.reset();
  state = rejectLiveFitSession(state, ctxNarrow);
  state = applyLiveFitStreamOpen(state, ctxNarrow, interactiveOpenNoFit, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxNarrow), false, "narrow must not retry after blockedKey");

  state = initialLiveFitSession(ctxWide.resetKey);
  optOut.reset();
  state = applyLiveFitStreamOpen(state, ctxWide, interactiveOpenNoFit, optOut);
  assert.equal(isLiveFitSessionActive(state, ctxWide), false, "wide viewport unchanged");

  state = initialLiveFitSession(ctxNarrow.resetKey);
  state = applyLiveFitStreamOpen(
    state,
    ctxNarrow,
    {
      cols: 200,
      rows: 120,
      headless: true,
      autoFitToken: token,
      mode: "interactive",
      fit: false,
      observeReason: null,
      requestedFit: false,
    },
    optOut,
  );
  assert.equal(isLiveFitSessionActive(state, ctxNarrow), true);
  assert.equal(state.autoFitToken, token, "headless token path still wins on narrow");
});
