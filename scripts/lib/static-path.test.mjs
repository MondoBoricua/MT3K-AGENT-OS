import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve, sep } from "node:path";
import { resolveInside } from "./static-path.mjs";

const ROOT = resolve("/srv/panel/dist");

test("a normal asset path resolves inside the root", () => {
  assert.equal(resolveInside(ROOT, "/assets/index-abc.js"), join(ROOT, "assets", "index-abc.js"));
  assert.equal(resolveInside(ROOT, "assets/index-abc.js"), join(ROOT, "assets", "index-abc.js"));
  assert.equal(resolveInside(ROOT, "/"), ROOT);
  assert.equal(resolveInside(ROOT, ""), ROOT);
});

test("parent segments that stay inside the root are allowed", () => {
  assert.equal(resolveInside(ROOT, "/assets/../logo.png"), join(ROOT, "logo.png"));
});

test("a decoded traversal is refused", () => {
  assert.equal(resolveInside(ROOT, "/../../../etc/hosts"), null);
  assert.equal(resolveInside(ROOT, "/../../LICENSE"), null);
  assert.equal(resolveInside(ROOT, "../secret"), null);
  assert.equal(resolveInside(ROOT, "/assets/../../data/hosts.json"), null);
});

test("a sibling folder that shares the root's prefix is refused", () => {
  assert.equal(resolveInside(ROOT, "/../dist-private/key"), null);
});

test("absolute-looking and odd inputs never leave the root", () => {
  assert.equal(resolveInside(ROOT, "//etc/hosts"), join(ROOT, "etc", "hosts"));
  assert.equal(resolveInside(ROOT, "/a\0b"), null);
  assert.equal(resolveInside(ROOT, undefined), null);
  const withBackslashes = resolveInside(ROOT, "\\..\\..\\secret");
  assert.ok(withBackslashes === null || withBackslashes.startsWith(ROOT + sep), "backslash traversal stays inside or is refused");
});
