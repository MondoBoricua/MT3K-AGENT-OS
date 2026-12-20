import assert from "node:assert/strict";
import test from "node:test";
import { CLAUDE_PANE_MODES, readClaudePaneMode } from "../src/lib/claude-pane-mode.ts";

test("reads each measured Claude permission footer at an empty prompt", () => {
  for (const [mode] of CLAUDE_PANE_MODES) {
    assert.equal(readClaudePaneMode(`❯ old input\n  ✓ done\n───\n❯ \n───\n  \x1b[32m⏵⏵ ${mode}\x1b[0m (shift+tab to cycle)\n`), mode);
  }
});

test("does not interpret an occupied prompt or modal as safe to cycle", () => {
  assert.equal(readClaudePaneMode("❯ draft\n───\n  ⏵⏵ auto mode on"), undefined);
  assert.equal(readClaudePaneMode("❯ \n───\n  ⏵⏵ auto mode on\nenter to confirm · esc to cancel"), undefined);
  assert.equal(readClaudePaneMode("❯ \n───\n  unknown footer"), undefined);
});
