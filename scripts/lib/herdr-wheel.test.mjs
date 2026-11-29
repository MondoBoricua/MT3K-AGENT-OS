import test from "node:test";
import assert from "node:assert/strict";
import { mouseReportingOf } from "./herdr-panes.mjs";
import { startHerdrStream, streamFrame } from "./herdr-stream.mjs";

const ESC = "\x1b";

test("mouseReportingOf: el último estado de los modos de ratón manda", () => {
  assert.equal(mouseReportingOf(Buffer.from(`${ESC}[?1000l${ESC}[?1002l${ESC}[?1003l${ESC}[?2004h`)), false);
  assert.equal(mouseReportingOf(Buffer.from(`${ESC}[?1000l${ESC}[?1006l hola ${ESC}[?1000h${ESC}[?1006h`)), true);
  assert.equal(mouseReportingOf(Buffer.from(`${ESC}[?1002h${ESC}[?1002l`)), false);
  assert.equal(mouseReportingOf(Buffer.from(`${ESC}[?1004;1003h`)), true, "varios modos en una secuencia");
  assert.equal(mouseReportingOf(Buffer.from(`${ESC}[?1006h${ESC}[?1004h`)), false, "1006 solo es el formato, no activa el ratón");
  assert.equal(mouseReportingOf(Buffer.from("texto ?1000h sin escape")), false);
  assert.equal(mouseReportingOf(null), false);
});

test("streamFrame: el diff lleva tui_wheel", () => {
  const a = streamFrame(null, "uno", true, true);
  assert.equal(JSON.parse(streamFrame(a.lines, "uno\ndos", true, true).payload).tui_wheel, true);
  assert.equal(JSON.parse(streamFrame(a.lines, "uno\ndos", true).payload).tui_wheel, false);
});

test("startHerdrStream: avisa tui_wheel al empezar y cuando cambia, aunque el fotograma sea igual", async () => {
  const out = [];
  let wheel = false;
  const s = startHerdrStream({
    id: "hc:t1", tickMs: 5, minTickMs: 5, lineDiffs: true,
    write: (x) => out.push(x), end: () => {},
    has: async () => true,
    view: async () => ({ ok: true, text: "igual", tuiWheel: wheel }),
  });
  await new Promise((r) => setTimeout(r, 30));
  wheel = true;
  await new Promise((r) => setTimeout(r, 30));
  s.stop();
  const alts = out.filter((x) => x.startsWith("event: alt")).map((x) => JSON.parse(x.split("data: ")[1]));
  assert.deepEqual(alts, [
    { alt: false, mouse_sgr: false, tui_wheel: false },
    { alt: false, mouse_sgr: false, tui_wheel: true },
  ]);
  assert.equal(out.filter((x) => x.startsWith("data: ")).length, 1, "el fotograma igual no se reenvía");
});
