import test from "node:test";
import assert from "node:assert/strict";
import { applyMention, findMention, rankMentionEntries, splitMentionQuery } from "../src/lib/mention.ts";

test("finds the mention that ends at the cursor", () => {
  assert.deepEqual(findMention("mira @src/co", 12), { start: 5, query: "src/co" });
  assert.deepEqual(findMention("@", 1), { start: 0, query: "" });
  assert.deepEqual(findMention("a\n@x y", 4), { start: 2, query: "x" });
});

test("ignores an @ inside a word, a finished mention and a cursor before it", () => {
  assert.equal(findMention("correo a@b.com", 14), null);
  assert.equal(findMention("mira @src ", 10), null);
  assert.equal(findMention("mira @src", 4), null);
  assert.equal(findMention('@"con espacio', 13), null);
});

test("splits the query into folder and name filter", () => {
  assert.deepEqual(splitMentionQuery("src/lib/pa"), { dir: "src/lib", name: "pa" });
  assert.deepEqual(splitMentionQuery("pa"), { dir: "", name: "pa" });
  assert.deepEqual(splitMentionQuery("src/"), { dir: "src", name: "" });
});

test("ranks prefix matches first, then folders, and hides dotfiles unless asked", () => {
  const entries = [{ name: ".git", dir: true }, { name: "notes-app.md", dir: false }, { name: "app.ts", dir: false }, { name: "apps", dir: true }, { name: "zeta", dir: true }];
  assert.deepEqual(rankMentionEntries(entries, "app").map(e => e.name), ["apps", "app.ts", "notes-app.md"]);
  assert.deepEqual(rankMentionEntries(entries, "").map(e => e.name), ["apps", "zeta", "app.ts", "notes-app.md"]);
  assert.deepEqual(rankMentionEntries(entries, ".g").map(e => e.name), [".git"]);
});

test("inserts a file with a trailing space and keeps a folder open", () => {
  const text = "mira @src/co y dime";
  const mention = findMention(text, 12)!;
  assert.deepEqual(applyMention(text, mention, 12, "src/components", true), { text: "mira @src/components/ y dime", cursor: 21 });
  assert.deepEqual(applyMention(text, mention, 12, "src/config.ts", false), { text: "mira @src/config.ts  y dime", cursor: 20 });
});

test("quotes a path that has spaces", () => {
  const mention = findMention("@mi", 3)!;
  assert.deepEqual(applyMention("@mi", mention, 3, "mi carpeta/a b.txt", false), { text: '@"mi carpeta/a b.txt" ', cursor: 22 });
});
