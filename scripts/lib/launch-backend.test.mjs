import test from "node:test";
import assert from "node:assert/strict";
import { LAUNCH_BACKENDS, parseLaunchBackend, resolveLaunchBackend } from "./launch-backend.mjs";

test("parseLaunchBackend: valores válidos", () => {
  assert.deepEqual(LAUNCH_BACKENDS, ["tmux", "herdr"]);
  assert.equal(parseLaunchBackend('{"backend":"herdr"}'), "herdr");
  assert.equal(parseLaunchBackend('{"backend":"tmux"}'), "tmux");
});

test("parseLaunchBackend: ausente, corrupto o fuera de la lista → tmux", () => {
  for (const raw of [undefined, null, "", "{", "nope", "null", "[]", '{"backend":"screen"}', '{"backend":"HERDR"}', '{"backend":1}', '{"backend":null}', "{}", '{"backend":["herdr"]}']) {
    assert.equal(parseLaunchBackend(raw), "tmux", String(raw));
  }
});

test("resolveLaunchBackend: la elección guardada manda, esté o no instalado Herdr", () => {
  assert.deepEqual(resolveLaunchBackend('{"backend":"tmux"}', true), { backend: "tmux", explicit: true });
  assert.deepEqual(resolveLaunchBackend('{"backend":"herdr"}', false), { backend: "herdr", explicit: true });
});

test("resolveLaunchBackend: sin elección → herdr si está instalado, tmux si no", () => {
  for (const raw of [undefined, null, "", "{", "null", "[]", "{}", '{"backend":"screen"}', '{"backend":1}']) {
    assert.deepEqual(resolveLaunchBackend(raw, true), { backend: "herdr", explicit: false }, String(raw));
    assert.deepEqual(resolveLaunchBackend(raw, false), { backend: "tmux", explicit: false }, String(raw));
    assert.deepEqual(resolveLaunchBackend(raw, undefined), { backend: "tmux", explicit: false }, String(raw));
  }
});
