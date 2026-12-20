import test from "node:test";
import assert from "node:assert/strict";
import { forgetSession, readSession, rememberSession, sessionStillOpen } from "../src/lib/last-session.ts";

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
}

test("remembers, reads back and forgets the last session", () => {
  const store = memoryStore();
  assert.equal(readSession(store), null);
  rememberSession({ agent: "local:claude", pane: "hc:t19m" }, store);
  assert.deepEqual(readSession(store), { agent: "local:claude", pane: "hc:t19m" });
  forgetSession(store);
  assert.equal(readSession(store), null);
});

test("ignores a saved value that is not a session", () => {
  for (const raw of ["{", "[]", "7", '{"agent":"a"}', '{"agent":"","pane":"p"}', JSON.stringify({ agent: "a", pane: "p".repeat(201) }), '{"agent":1,"pane":2}']) {
    assert.equal(readSession(memoryStore({ "mt3k.lastSession": raw })), null, raw);
  }
});

test("a storage that throws never breaks the panel", () => {
  const broken = { getItem: () => { throw new Error("private mode"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("x"); } };
  assert.equal(readSession(broken), null);
  rememberSession({ agent: "a", pane: "p" }, broken);
  forgetSession(broken);
});

test("the saved session counts only while its agent still has that pane", () => {
  const agents = [{ key: "local:claude", panes: ["hc:t1", "hc:t2"] }, { key: "coding:claude", panes: ["hc:t1"] }];
  assert.equal(sessionStillOpen({ agent: "local:claude", pane: "hc:t2" }, agents), true);
  assert.equal(sessionStillOpen({ agent: "coding:claude", pane: "hc:t2" }, agents), false);
  assert.equal(sessionStillOpen({ agent: "local:codex", pane: "hc:t1" }, agents), false);
  assert.equal(sessionStillOpen(null, agents), false);
});
