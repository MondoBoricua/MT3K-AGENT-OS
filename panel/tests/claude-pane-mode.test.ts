import { readFileSync } from "node:fs";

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

test("the mode selector accepts the painted hint and refuses the same editable text", () => {
  const footer = "\n───\n  ⏵⏵ auto mode on (shift+tab to cycle)";
  assert.equal(readClaudePaneMode('❯ \x1b[7mT\x1b[0m\x1b[2mry "how does this work?"\x1b[0m' + footer, true), "auto mode on");
  assert.equal(readClaudePaneMode('❯ Try "how does this work?"' + footer, true), undefined);
});

test("the real Claude custom statusline reports bypass and still rejects its typed draft", () => {
  const read = (name: string) => readFileSync(new URL(`../../scripts/lib/fixtures/pane-prompt/claude-real-config-${name}.ansi`, import.meta.url), "utf8");
  assert.equal(readClaudePaneMode(read("hint"), true), "bypass permissions on");
  assert.equal(readClaudePaneMode(read("draft"), true), undefined);
});
