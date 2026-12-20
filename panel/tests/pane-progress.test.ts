import test from "node:test";
import assert from "node:assert/strict";
import { progressLabel, readPaneProgress } from "../src/lib/pane-progress.ts";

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

test("labels the pill with what was read", () => {
  assert.equal(progressLabel({ elapsed: "33s", tokens: "2.3k" }), "Trabajando… 33s · 2.3k tokens");
  assert.equal(progressLabel({ elapsed: "5s" }), "Trabajando… 5s");
  assert.equal(progressLabel(), "Trabajando…");
});
