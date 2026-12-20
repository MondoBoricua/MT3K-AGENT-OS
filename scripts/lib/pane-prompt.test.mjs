import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { paintToAnsiLines } from "./herdr-paint.mjs";
import { readPanePrompt } from "./pane-prompt.mjs";

for (const agent of ["claude", "codex"]) {
  test(`measured ${agent} frame distinguishes the startup composer from typed text`, () => {
    const read = name => readFileSync(new URL(`./fixtures/pane-prompt/${agent}-${name}.ansi`, import.meta.url), "utf8");
    assert.equal(readPanePrompt(read("start"), agent, {styled:true})?.empty, true);
    assert.equal(readPanePrompt(read("typed"), agent, {styled:true})?.empty, false);
  });
}

test("styled placeholders require a dim or grey prompt, not matching text", () => {
  for (const [agent, mark, hint] of [
    ["claude", "❯", 'Try "how do I log an error?"'],
    ["codex", "›", "Ask Codex to do anything"],
  ]) {
    assert.equal(readPanePrompt(`${mark} \x1b[2m${hint}\x1b[0m`, agent, {styled:true})?.empty, true);
    assert.equal(readPanePrompt(`${mark} ${hint}`, agent, {styled:true})?.empty, false);
    assert.equal(readPanePrompt(`${mark} ${hint}`, agent, {styled:false})?.empty, true);
    assert.equal(readPanePrompt(`${mark} \x1b[2m${hint}\x1b[22m x`, agent, {styled:true})?.empty, false);
    assert.equal(readPanePrompt(`${mark} \x1b[38;2;2;255;255m${hint}`, agent, {styled:true})?.empty, false);
  }
});

test("unknown fallback text and a normal intensity continuation fail closed", () => {
  assert.equal(readPanePrompt("❯ unknown draft", "claude", {styled:false})?.empty, false);
  assert.equal(readPanePrompt("› unknown draft", "codex", {styled:false})?.empty, false);
  assert.equal(readPanePrompt("❯ \x1b[2mplaceholder\x1b[0m\ncontinued draft\n────────", "claude", {styled:true})?.empty, false);
});

test("a prompt-shaped row inside a multiline Claude draft does not hide the draft", () => {
  assert.equal(readPanePrompt("──────\n❯ real draft\n❯\n──────\n  ⏵⏵ auto mode on", "claude", {styled:true})?.empty, false);
});

test("a captured Claude hint has one inverse cursor cell over a dim tail", () => {
  const frame = readFileSync(new URL("./fixtures/pane-prompt/claude-fresh-hint.ansi", import.meta.url), "utf8");
  assert.equal(readPanePrompt(frame, "claude", {styled:true})?.empty, true);
  assert.equal(readPanePrompt(frame.replace(/\x1b\[2m/g, ""), "claude", {styled:true})?.empty, false);
  assert.equal(readPanePrompt("❯ \x1b[7mT\x1b[0m", "claude", {styled:true})?.empty, false);
});

test("a captured post-turn frame selects the blank composer over the transcript prompt", () => {
  const frame = readFileSync(new URL("./fixtures/pane-prompt/claude-post-turn.ansi", import.meta.url), "utf8");
  const result = readPanePrompt(frame, "claude", {styled:true});
  assert.equal(result?.empty, true);
  assert.equal(result.lines[result.index].trim(), "❯");
});


test("indented prompt glyphs and dividers in drafts do not replace the active prompt", () => {
  assert.equal(readPanePrompt("› first line of a draft\n  ›\n  GPT-6.3-Astra low · /tmp/scratch", "codex", {styled:true})?.empty, false);
  assert.equal(readPanePrompt("────\n❯ first line of a draft\n  ────\n  ❯\n────\n  ⏵⏵ auto mode on", "claude", {styled:true})?.empty, false);
});

test("post-turn styled suggestion text needs dim paint and no normal draft cells", () => {
  const frame = readFileSync(new URL("./fixtures/pane-prompt/claude-post-turn.ansi", import.meta.url), "utf8");
  const candidate = frame.replace(/^❯\s*$/mu, "❯ \x1b[2mShow another logging example\x1b[0m");
  assert.equal(readPanePrompt(candidate, "claude", {styled:true})?.empty, true);
  assert.equal(readPanePrompt(candidate.replace(/\x1b\[2m/g, ""), "claude", {styled:true})?.empty, false);
  assert.equal(readPanePrompt(candidate, "claude", {styled:false})?.empty, false);
});

test("whitespace drafts remain busy even when all visible draft cells are spaces", () => {
  for (const [agent, marker] of [["claude", "❯ "], ["codex", "› "]]) {
    for (const styled of [true, false]) {
      assert.equal(readPanePrompt(marker, agent, {styled})?.empty, true);
      assert.equal(readPanePrompt(marker + " ", agent, {styled})?.empty, false);
      assert.equal(readPanePrompt(marker + "   \n", agent, {styled})?.empty, false);
      assert.equal(readPanePrompt(marker + "\n    ", agent, {styled})?.empty, false);
    }
    assert.equal(readPanePrompt(marker + "\x1b[2m   \x1b[0m", agent, {styled:true})?.empty, false);
  }
});

test("Herdr paint recovers spaces elided from Claude’s prompt using the cursor column", () => {
  for (const [column, empty] of [[3, true], [4, false], [6, false]]) {
    const bytes = `❯ \r\n──────\r\n  ⏵⏵ auto mode on\x1b[1;${column}H`;
    const { lines } = paintToAnsiLines(bytes, { cols: 80, rows: 10, preserveCursorPadding: true });
    assert.equal(readPanePrompt(lines.join("\n"), "claude", { styled: true })?.empty, empty);
  }
});
