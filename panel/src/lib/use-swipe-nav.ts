import { useEffect, useRef } from "react";
import type { RefObject } from "react";

// Horizontal swipe to step to the previous / next item of an ordered list (phone session switch).
// The decision is pure (classifySwipe, neighborIndex); the hook only wires passive touch listeners.

/** The finger has to travel at least this far horizontally. */
export const SWIPE_MIN_DISTANCE_PX = 56;
/** Vertical travel allowed, as a fraction of the horizontal travel: above it the gesture is a scroll. */
export const SWIPE_MAX_VERTICAL_DRIFT_RATIO = 0.5;
/** Slower than this is a drag, a long press or a text selection, not a flick. */
export const SWIPE_MAX_DURATION_MS = 600;
/** Strip on each side of the screen left to the system (iOS back / forward swipe). */
export const SWIPE_SYSTEM_EDGE_PX = 12;

export type SwipeDirection = "left" | "right";

export type SwipeSample = {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  elapsedMs: number;
  viewportWidth: number;
};

/** "left" = the finger moved towards the left edge, "right" = towards the right edge, null = not a swipe. */
export function classifySwipe({ startX, startY, endX, endY, elapsedMs, viewportWidth }: SwipeSample): SwipeDirection | null {
  const values = [startX, startY, endX, endY, elapsedMs, viewportWidth];
  if (!values.every(Number.isFinite)) return null;
  if (viewportWidth <= 0 || elapsedMs < 0 || elapsedMs > SWIPE_MAX_DURATION_MS) return null;
  if (startX < SWIPE_SYSTEM_EDGE_PX || startX > viewportWidth - SWIPE_SYSTEM_EDGE_PX) return null;
  const dx = endX - startX;
  const dy = endY - startY;
  const distance = Math.abs(dx);
  if (distance < SWIPE_MIN_DISTANCE_PX) return null;
  if (Math.abs(dy) > distance * SWIPE_MAX_VERTICAL_DRIFT_RATIO) return null;
  return dx < 0 ? "left" : "right";
}

/** Swiping left brings the next item, swiping right the previous one. No wrap around: null at either end. */
export function neighborIndex(currentIndex: number, count: number, direction: SwipeDirection): number | null {
  if (!Number.isInteger(currentIndex) || !Number.isInteger(count)) return null;
  if (currentIndex < 0 || currentIndex >= count) return null;
  const next = direction === "left" ? currentIndex + 1 : currentIndex - 1;
  return next >= 0 && next < count ? next : null;
}

const TEXT_ENTRY_SELECTOR = "input, textarea, select, [contenteditable]";

/** True when the touch starts on something that already uses horizontal movement (a text field, a strip that scrolls sideways). */
function ownsHorizontalTouch(target: Element, root: Element): boolean {
  if (target.closest(TEXT_ENTRY_SELECTOR)) return true;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    const overflowX = getComputedStyle(el).overflowX;
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

type SwipeNavOptions = {
  enabled: boolean;
  /** Only touches that start inside an element matching this selector count. */
  zoneSelector: string;
  onSwipe: (direction: SwipeDirection) => void;
};

type SwipeStart = { id: number; x: number; y: number; at: number };

/** Attach the returned ref to a container; touches that start in a zone inside it are read as swipes. */
export function useSwipeNav<T extends HTMLElement>({ enabled, zoneSelector, onSwipe }: SwipeNavOptions): RefObject<T> {
  const rootRef = useRef<T>(null);
  const onSwipeRef = useRef(onSwipe);
  onSwipeRef.current = onSwipe;

  useEffect(() => {
    const root = rootRef.current;
    if (!enabled || !root) return;
    let start: SwipeStart | null = null;

    const onStart = (event: TouchEvent) => {
      start = null;
      if (event.touches.length !== 1) return; // pinch or a second finger: not a swipe
      const touch = event.touches[0];
      const target = event.target instanceof Element ? event.target : null;
      if (!touch || !target || !target.closest(zoneSelector) || ownsHorizontalTouch(target, root)) return;
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, at: event.timeStamp };
    };
    const onEnd = (event: TouchEvent) => {
      const began = start;
      start = null;
      if (!began || event.touches.length > 0) return;
      const touch = Array.from(event.changedTouches).find((t) => t.identifier === began.id);
      if (!touch) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return; // the user was selecting text
      const direction = classifySwipe({
        startX: began.x, startY: began.y, endX: touch.clientX, endY: touch.clientY,
        elapsedMs: event.timeStamp - began.at, viewportWidth: window.innerWidth,
      });
      if (direction) onSwipeRef.current(direction);
    };
    const onCancel = () => { start = null; };

    root.addEventListener("touchstart", onStart, { passive: true });
    root.addEventListener("touchend", onEnd, { passive: true });
    root.addEventListener("touchcancel", onCancel, { passive: true });
    return () => {
      root.removeEventListener("touchstart", onStart);
      root.removeEventListener("touchend", onEnd);
      root.removeEventListener("touchcancel", onCancel);
    };
  }, [enabled, zoneSelector]);

  return rootRef;
}
