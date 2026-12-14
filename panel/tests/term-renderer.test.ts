import { test } from "node:test";
import assert from "node:assert/strict";
import { HERDR_LIVE_PREF, KITTY_IMAGES_PREF, parseHerdrLive, parseKittyImages, parseTermRenderer, TERM_RENDERER_KEY } from "../src/lib/term-renderer.ts";

test("only explicit html opts out of xterm", () => {
  assert.equal(TERM_RENDERER_KEY, "mt3k.termRenderer");
  assert.equal(parseTermRenderer("html"), "html");
  for (const value of [null, "", "xterm", "HTML", "unknown"]) assert.equal(parseTermRenderer(value), "xterm");
});

test("herdr live terminal defaults to on and only 0/false opts out", () => {
  assert.equal(HERDR_LIVE_PREF, "mt3k.herdrLive");
  assert.equal(parseHerdrLive("0"), false);
  assert.equal(parseHerdrLive("false"), false);
  for (const value of [null, "", "1", "true", "yes"]) assert.equal(parseHerdrLive(value), true);
});

test("kitty images pref defaults to on and only 0/false opts out", () => {
  assert.equal(KITTY_IMAGES_PREF, "mt3k.kittyImages");
  assert.equal(parseKittyImages("0"), false);
  assert.equal(parseKittyImages("false"), false);
  for (const value of [null, "", "1", "true"]) assert.equal(parseKittyImages(value), true);
});
