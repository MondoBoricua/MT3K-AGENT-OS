import test from "node:test";
import assert from "node:assert/strict";
import {
  createHerdrStreamRegistry,
  HERDR_STREAM_MIN_TICK_MS,
  HERDR_STREAM_NUDGE_DELAY_MS,
  HERDR_STREAM_NUDGE_FOLLOWUP_MS,
  HERDR_STREAM_NUDGE_MIN_GAP_MS,
  startHerdrStream,
} from "./herdr-stream.mjs";

const idleMs = HERDR_STREAM_MIN_TICK_MS;

function defer() {
  let resolve;
  const p = new Promise((r) => { resolve = r; });
  return { p, resolve };
}

test("sin nudge: cadencia idle sigue en HERDR_STREAM_MIN_TICK_MS", async () => {
  const times = [];
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      times.push(Date.now());
      return { ok: true, text: String(times.length) };
    },
  });
  await new Promise((r) => setTimeout(r, idleMs * 2 + 80));
  s.stop();
  assert.equal(times.length, 3, "arranque inmediato + dos ticks idle");
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  for (const g of gaps) {
    assert.ok(g >= idleMs - 40 && g <= idleMs + 120, `gap ${g} ms fuera de rango`);
  }
});

test("nudge: lectura antes del intervalo idle", async () => {
  let reads = 0;
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      reads++;
      return { ok: true, text: `v${reads}` };
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, 1);
  s.nudge();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_DELAY_MS + 40));
  assert.ok(reads >= 2, "nudge dispara lectura mucho antes de 1 s");
  s.stop();
});

test("ráfaga de 10 nudges: como máximo dos lecturas extra por nudge", async () => {
  let reads = 0;
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      reads++;
      return { ok: true, text: "x" };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  const base = reads;
  for (let i = 0; i < 10; i++) s.nudge();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_FOLLOWUP_MS + HERDR_STREAM_NUDGE_DELAY_MS + 80));
  s.stop();
  assert.equal(reads - base, 2, "solo delay + followup, coalescidos");
});

test("nudge con lectura en vuelo: una más al terminar, nunca dos concurrentes", async () => {
  let reads = 0;
  let inFlight = 0;
  let peak = 0;
  const gate = defer();
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      reads++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (reads === 1) await gate.p;
      inFlight--;
      return { ok: true, text: `v${reads}` };
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  s.nudge();
  s.nudge();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_DELAY_MS + 20));
  assert.equal(reads, 1, "primer read aún bloqueado");
  gate.resolve();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_MIN_GAP_MS + HERDR_STREAM_NUDGE_FOLLOWUP_MS + 80));
  s.stop();
  assert.equal(peak, 1);
  assert.equal(reads, 3, "inicial + una repris tras vuelo + followup");
});

test("view() lanza una vez: sin rechazo huérfano y el bucle sigue leyendo", async () => {
  let n = 0;
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      if (++n === 2) throw new Error("boom");
      return { ok: true, text: `v${n}` };
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  s.nudge();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_DELAY_MS + HERDR_STREAM_NUDGE_FOLLOWUP_MS + 150));
  s.stop();
  assert.ok(n >= 3, "tras el throw el stream debe seguir haciendo lecturas");
});

test("gone() quita la entrada del registro sin wrapped.stop()", async () => {
  const reg = createHerdrStreamRegistry();
  let ended = false;
  reg.wrap("hc:t1", (onClose) => startHerdrStream({
    id: "hc:t1",
    tickMs: 10,
    minTickMs: 10,
    lineDiffs: false,
    write: () => {},
    end: () => { ended = true; },
    onClose,
    has: async () => false,
    view: async () => ({ ok: true, text: "" }),
  }));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ended, true);
  assert.equal(reg.count("hc:t1"), 0);
});

test("tras stop: nudge no hace nada ni deja timers", async () => {
  let reads = 0;
  const s = startHerdrStream({
    id: "hc:t1",
    tickMs: idleMs,
    minTickMs: idleMs,
    lineDiffs: false,
    write: () => {},
    end: () => {},
    has: async () => true,
    view: async () => {
      reads++;
      return { ok: true, text: "x" };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  s.stop();
  const afterStop = reads;
  s.nudge();
  s.nudge();
  await new Promise((r) => setTimeout(r, HERDR_STREAM_NUDGE_FOLLOWUP_MS + 100));
  assert.equal(reads, afterStop);
});