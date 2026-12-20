import test from "node:test";
import assert from "node:assert/strict";
import { progressLabel, readPaneActivity, readPaneProgress, readPaneTail } from "../src/lib/pane-progress.ts";

const footer = "\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt";

test("reads elapsed time and tokens from the Claude Code status line", () => {
  const screen = "  Working… (ctrl+o to expand)\n\n· Forming… (33s · ↓ 2.3k tokens · thought for 3s)" + footer;
  assert.deepEqual(readPaneProgress(screen), { elapsed: "33s", tokens: "2.3k" });
});

test("skips a task description inside the parentheses", () => {
  const screen = "✶ Discombobulating… (Wait for the pets review report · 23m 32s · ↓ 73.6k tokens)\n  ⎿  Tip: Run /install-slack-app" + footer;
  assert.deepEqual(readPaneProgress(screen), { elapsed: "23m 32s", tokens: "73.6k" });
});

test("reads a status line with a time and no tokens, through colour codes", () => {
  const screen = "\x1b[2m• Working (1m 05s • esc to interrupt)\x1b[0m\n\n› ";
  assert.deepEqual(readPaneProgress(screen), { elapsed: "1m 05s", tokens: undefined });
});

test("returns nothing when no status line is on screen", () => {
  assert.equal(readPaneProgress("  Working… (ctrl+o to expand)\nsome output (see notes)" + footer), undefined);
  assert.equal(readPaneProgress(""), undefined);
});

test("keeps the lines above the prompt box and drops glyphs a web font cannot draw", () => {
  const screen = "\x1b[1m⏺ Bash(ls)\x1b[0m\n  ⎿  file.txt\n\n· Forming… (33s · ↓ 2.3k tokens)\n        \u{10FEEE}\u0305\u{10FEEE}\u030D     [-]\n   \u{10FEEE}\u0305\n" + footer;
  assert.deepEqual(readPaneActivity(screen), ["⏺ Bash(ls)", "  ⎿  file.txt", "· Forming… (33s · ↓ 2.3k tokens)"]);
});

test("shows at most the last ten lines and copes with a screen that has no prompt box", () => {
  const screen = Array.from({ length: 14 }, (_, i) => "line " + i).join("\n");
  const lines = readPaneActivity(screen);
  assert.equal(lines.length, 10);
  assert.equal(lines.at(-1), "line 13");
});

test("the tail of a blocked screen keeps the dialog and its options", () => {
  const screen = "⏺ Bash(touch x)\n\n────────\n Bash command\n   touch x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n────────\n Esc to cancel · Tab to amend";
  const tail = readPaneTail(screen);
  assert.ok(tail.includes(" ❯ 1. Yes") && tail.includes("   2. No") && tail.at(-1) === " Esc to cancel · Tab to amend", "a rule right above the footer is not the top of the dialog");
  assert.equal(readPaneTail(Array.from({ length: 50 }, (_, i) => "l" + i).join("\n")).length, 30);
});

test("the dialog starts after the last solid rule and keeps dashed separators", () => {
  const screen = "old output\n● Working… (ctrl+o to expand)\n────────────\n Ask  Vista  Submit\n ¿Cómo se ve?\n ❯ 1. Completa\n   2. Cortada\n╌╌╌╌╌╌╌╌╌╌╌╌\n Enter to select · Esc to cancel";
  assert.deepEqual(readPaneTail(screen), [" Ask  Vista  Submit", " ¿Cómo se ve?", " ❯ 1. Completa", "   2. Cortada", "╌╌╌╌╌╌╌╌╌╌╌╌", " Enter to select · Esc to cancel"]);
});

test("labels the pill with what was read", () => {
  assert.equal(progressLabel({ elapsed: "33s", tokens: "2.3k" }), "Trabajando… 33s · 2.3k tokens");
  assert.equal(progressLabel({ elapsed: "5s" }), "Trabajando… 5s");
  assert.equal(progressLabel(), "Trabajando…");
});
