import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTermRenderer, TERM_RENDERER_KEY } from "../src/lib/term-renderer.ts";

test("only explicit html opts out of xterm", () => {
  assert.equal(TERM_RENDERER_KEY, "mt3k.termRenderer");
  assert.equal(parseTermRenderer("html"), "html");
  for (const value of [null, "", "xterm", "HTML", "unknown"]) assert.equal(parseTermRenderer(value), "xterm");
});
