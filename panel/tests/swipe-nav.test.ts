import assert from "node:assert/strict";
import test from "node:test";
import {
  classifySwipe, neighborIndex,
  SWIPE_MAX_DURATION_MS, SWIPE_MAX_VERTICAL_DRIFT_RATIO, SWIPE_MIN_DISTANCE_PX, SWIPE_SYSTEM_EDGE_PX,
} from "../src/lib/use-swipe-nav.ts";

const VIEWPORT = 390;
const swipe = (over: Partial<Parameters<typeof classifySwipe>[0]> = {}) =>
  classifySwipe({ startX: 200, startY: 400, endX: 200, endY: 400, elapsedMs: 180, viewportWidth: VIEWPORT, ...over });

test("a quick horizontal flick is a swipe in the direction the finger moved", () => {
  assert.equal(swipe({ endX: 200 - 120 }), "left");
  assert.equal(swipe({ endX: 200 + 120 }), "right");
});

test("the minimum distance is inclusive and anything shorter is a tap", () => {
  assert.equal(swipe({ endX: 200 + SWIPE_MIN_DISTANCE_PX }), "right");
  assert.equal(swipe({ endX: 200 - SWIPE_MIN_DISTANCE_PX }), "left");
  assert.equal(swipe({ endX: 200 + SWIPE_MIN_DISTANCE_PX - 1 }), null);
  assert.equal(swipe(), null);
});

test("too much vertical drift is a scroll, not a swipe", () => {
  const dx = 100;
  assert.equal(swipe({ endX: 200 + dx, endY: 400 + dx * SWIPE_MAX_VERTICAL_DRIFT_RATIO }), "right");
  assert.equal(swipe({ endX: 200 + dx, endY: 400 - dx * SWIPE_MAX_VERTICAL_DRIFT_RATIO - 1 }), null);
  assert.equal(swipe({ endY: 400 + 300 }), null);
});

test("a slow drag is not a swipe", () => {
  assert.equal(swipe({ endX: 80, elapsedMs: SWIPE_MAX_DURATION_MS }), "left");
  assert.equal(swipe({ endX: 80, elapsedMs: SWIPE_MAX_DURATION_MS + 1 }), null);
});

test("touches that start on either screen edge are left to the system", () => {
  assert.equal(swipe({ startX: SWIPE_SYSTEM_EDGE_PX - 1, endX: 150 }), null);
  assert.equal(swipe({ startX: SWIPE_SYSTEM_EDGE_PX, endX: 150 }), "right");
  assert.equal(swipe({ startX: VIEWPORT - SWIPE_SYSTEM_EDGE_PX + 1, endX: 200 }), null);
  assert.equal(swipe({ startX: VIEWPORT - SWIPE_SYSTEM_EDGE_PX, endX: 200 }), "left");
});

test("a swipe may end on the edge or outside the viewport", () => {
  assert.equal(swipe({ endX: -5 }), "left");
  assert.equal(swipe({ endX: VIEWPORT + 5 }), "right");
});

test("bad numbers never produce a swipe", () => {
  assert.equal(swipe({ endX: Number.NaN }), null);
  assert.equal(swipe({ startY: Number.POSITIVE_INFINITY }), null);
  assert.equal(swipe({ endX: 80, elapsedMs: -1 }), null);
  assert.equal(swipe({ endX: 80, viewportWidth: 0 }), null);
});

test("neighborIndex: left goes to the next item, right to the previous", () => {
  assert.equal(neighborIndex(1, 3, "left"), 2);
  assert.equal(neighborIndex(1, 3, "right"), 0);
});

test("neighborIndex does not wrap around at the ends", () => {
  assert.equal(neighborIndex(2, 3, "left"), null);
  assert.equal(neighborIndex(0, 3, "right"), null);
  assert.equal(neighborIndex(0, 1, "left"), null);
  assert.equal(neighborIndex(0, 1, "right"), null);
});

test("neighborIndex ignores a current item that is not in the list", () => {
  assert.equal(neighborIndex(-1, 3, "left"), null);
  assert.equal(neighborIndex(-1, 3, "right"), null);
  assert.equal(neighborIndex(3, 3, "right"), null);
  assert.equal(neighborIndex(0, 0, "left"), null);
  assert.equal(neighborIndex(0.5, 3, "left"), null);
});
