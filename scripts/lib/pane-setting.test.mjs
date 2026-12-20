import { readFileSync } from "node:fs";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPaneSetting } from "./pane-setting.mjs";

const claudeIdle = "❯ \n────\n  ⏵⏵ auto mode on (shift+tab to cycle)";
const codexIdle = (model = "GPT-A", effort = "low") =>
  `› Ask Codex to do anything\n\n  ${model} ${effort} · /scratch\n  ← for agents · ? for shortcuts`;
const slash = (name, kind) => name === "codex"
  ? "› /model  choose what model and reasoning effort to use\n› /model\n  GPT-A low · /scratch"
  : `❯ /${kind}\n────\n  ❯ /${kind}  ${kind === "model" ? "Switch model" : "Set the model's effort level"}`;
const clause = "s to use this session only · enter to save · esc to cancel";
const claudeEffort = (i) => `Effort\n${" ".repeat([2, 10, 20][i])}▲────\nlow     medium    high\n${clause}`;
const claudeModel = (i) => `Select model\n${i === 0 ? "❯" : " "} 1. Fable ✔  Fable 5.2 · Details\n${i === 1 ? "❯" : " "} 2. Sonnet   Sonnet 5.5 · Details\n${clause}`;
const codexModel = (i) => `Select Model and Effort\n${i === 0 ? "›" : " "} 1. GPT-A (current)  description\n${i === 1 ? "›" : " "} 2. GPT-B            description\nenter select · esc back`;
const codexEffort = (model, i) => `Select Reasoning Level for ${model}\n${i === 0 ? "›" : " "} 1. Low (current)  description\n${i === 1 ? "›" : " "} 2. Medium         description\nenter default · s session · esc back`;

function fixture(name, kind, { start, status = "idle", noPicker = false, noSuggestion = false, menuAbove = false, longMenu = false, refuseStart = false, noConfirm = false, interruptCommit = false, expireInPicker = false } = {}) {
  const codex = name === "codex";
  const idle = codex ? codexIdle() : claudeIdle;
  let screen = start ?? idle;
  let level = "idle";
  let model = 0;
  let effort = 0;
  let clock = 0;
  const sent = [];
  const actions = createPaneSetting({
    inspect: async () => ({ pid: 123, name, screen, status }),
    read: async () => screen,
    pause: async () => {},
    now: () => clock,
    press: async (id, keys, identity, expected) => {
      assert.equal(identity.pid, 123);
      const [key] = keys;
      if (key === "s" && interruptCommit) screen = idle;
      if (key === "/" && refuseStart) return false;
      if (expected && !expected(screen)) return false;
      sent.push(keys.join(""));
      if (key === "/") {
        screen = noSuggestion ? claudeIdle.replace("❯ ", `❯ /${kind}`) : menuAbove ? "  ❯ /effort  Set the model's effort level\n    /code-review  Review the current diff\n────\n❯ /effort\n────\n  ⏵⏵ auto mode on" : slash(name, kind);
        if (longMenu) screen += "\n" + Array.from({length: 25}, (_, i) => `    /skill-${i}   Skill description`).join("\n");
        level = "slash";
        return true;
      } else if (key === "esc" || key === "ctrl+u") {
        level = codex && level === "effort" ? "model" : "idle";
      } else if (key === "enter" && level === "slash") {
        level = codex || kind === "model" ? "model" : "effort";
      } else if (key === "enter" && level === "model" && codex) {
        level = "effort";
        if (expireInPicker) clock = expireInPicker === true ? 15000 : expireInPicker;
      } else if (key === "s") {
        level = "idle";
        screen = noConfirm ? idle : codex ? codexIdle(model ? "GPT-B" : "GPT-A", effort ? "medium" : "low") :
          `❯ /${kind}\n` + (kind === "effort" ? "Set effort level to medium (this session only)" : "Set model to Sonnet 5.5 for this session only") + "\n" + idle;
        return true;
      } else if (level === "effort") {
        effort += key === "right" || key === "down" ? 1 : -1;
      } else {
        model += key === "down" ? 1 : -1;
      }
      screen = level === "idle" ? idle : noPicker ? "Unexpected screen" : level === "model" ?
        (codex ? codexModel(model) : claudeModel(model)) :
        (codex ? codexEffort(model ? "GPT-B" : "GPT-A", effort) : claudeEffort(effort));
      return true;
    },
  });
  return { sent, run: value => actions({ paneId: "%1", kind, value }) };
}

for (const [name, kind, value, keys] of [
  ["claude", "effort", "medium", ["/effort", "enter", "right", "s"]],
  ["claude", "model", "Sonnet", ["/model", "enter", "down", "s"]],
  ["codex", "effort", "Medium", ["/model", "enter", "enter", "down", "s"]],
  ["codex", "model", "GPT-B", ["/model", "enter", "down", "enter", "s"]],
]) test(`${name} ${kind} uses session-only confirmation`, async () => {
  const { run, sent } = fixture(name, kind);
  assert.deepEqual(await run(value), { ok: true, value });
  assert.deepEqual(sent, keys);
});

test("option listing closes both Codex picker levels", async () => {
  const { run, sent } = fixture("codex", "effort");
  assert.deepEqual(await run("?"), { ok: true, options: ["Low", "Medium"] });
  assert.deepEqual(sent, ["/model", "enter", "enter", "esc", "esc"]);
});

test("working / populated prompt / open dialog refuse without sending keys", async () => {
  for (const opts of [{ status: "working" }, { start: claudeIdle.replace("❯ ", "❯ draft") }, { start: claudeIdle + "\nenter to confirm" },
    { start: claudeIdle + " · esc to interrupt" }]) { // status still idle (a stale "done" sample) but the footer shows a running turn
    const { run, sent } = fixture("claude", "effort", opts);
    assert.equal((await run("medium")).ok, false);
    assert.deepEqual(sent, []);
  }
});

test("unknown values and unexpected picker screens do not reach session confirmation", async () => {
  for (const opts of [{}, { noPicker: true }]) {
    const { run, sent } = fixture("claude", "model", opts);
    assert.equal((await run("invalid")).ok, false);
    assert.deepEqual(sent, opts.noPicker ? ["/model", "enter"] : ["/model", "enter", "esc"]);
  }
});

test("an unrecognized slash suggestion never receives Enter", async () => {
  const { run, sent } = fixture("claude", "model", { noSuggestion: true });
  assert.match((await run("Sonnet")).err, /sugerencia/);
  assert.deepEqual(sent, ["/model", "ctrl+u"]);
});

test("no confirmation returns an error", async () => {
  const { run, sent } = fixture("claude", "effort", { noConfirm: true });
  assert.match((await run("medium")).err, /sin una confirmación/);
  assert.deepEqual(sent, ["/effort", "enter", "right", "s"]);
});

test("only one operation can run on each pane", async () => {
  const { run, sent } = fixture("codex", "model");
  const first = run("GPT-B");
  assert.match((await run("?")).err, /en curso/);
  assert.equal((await first).ok, true);
  assert.deepEqual(sent, ["/model", "enter", "down", "enter", "s"]);
});

test("caps arrow navigation even if every transition is valid", async () => {
  let level = -1;
  const sent = [];
  const screen = () => level === -2 ? slash("claude", "model") : level < 0 ? claudeIdle : "Select model\n" +
    Array.from({ length: 40 }, (_, index) => `${level === index ? "❯" : " "} ${index + 1}. Model${index}`).join("\n") + "\n" + clause;
  const run = createPaneSetting({
    inspect: async () => ({ pid: 1, name: "claude", status: "idle", screen: screen() }),
    read: async () => screen(), pause: async () => {},
    press: async (_paneId, keys) => {
      sent.push(...keys);
      if (keys[0] === "/") level = -2;
      if (keys[0] === "enter") level = 0;
      if (keys[0] === "down") level++;
      if (keys[0] === "esc") level = -1;
      return true;
    },
  });
  assert.match((await run({ paneId: "%1", kind: "model", value: "Model39" })).err, /límite/);
  assert.equal(sent.length, 29);
  assert.equal(sent.at(-1), "esc");
  assert.ok(!sent.includes("s"));
});


test("does not send s if the picker changes immediately before key delivery", async () => {
  const { run, sent } = fixture("claude", "model", { interruptCommit: true });
  assert.equal((await run("Sonnet")).ok, false);
  assert.deepEqual(sent, ["/model", "enter", "down"]);
});

test("deadline expiry sends no cleanup keys after the shared deadline", async () => {
  const { run, sent } = fixture("codex", "effort", { expireInPicker: true });
  assert.equal((await run("?")).ok, false);
  assert.deepEqual(sent, ["/model", "enter", "enter"]);
});

test("reserved time closes nested pickers before the shared deadline", async () => {
  const { run, sent } = fixture("codex", "effort", { expireInPicker: 13000 });
  assert.equal((await run("?")).ok, false);
  assert.deepEqual(sent, ["/model", "enter", "enter", "esc", "esc"]);
});

test("a refused initial key sends no cleanup key", async () => {
  const { run, sent } = fixture("claude", "model", { refuseStart: true });
  assert.equal((await run("Sonnet")).ok, false);
  assert.deepEqual(sent, []);
});

test("aliases share a lock and listing cooldown", async () => {
  let time = 1000;
  let screen = claudeIdle;
  const sent = [];
  const run = createPaneSetting({
    normalizePaneId: id => id.replace(/^%0+/, "%"),
    now: () => time, pause: async () => {},
    inspect: async () => ({pid:1,name:"claude",status:"idle",screen}),
    read: async () => screen,
    press: async (identity, keys) => {
      assert.equal(identity, "%1");
      sent.push(keys[0]);
      if (keys[0] === "/") screen = slash("claude", "model");
      if (keys[0] === "enter") screen = claudeModel(0);
      if (keys[0] === "esc") screen = claudeIdle;
      return true;
    },
  });
  const list = paneId => run({ paneId, kind: "model", value: "?" });
  const pending = list("%01");
  assert.equal(run.isActive("%001"), true);
  assert.equal((await list("%1")).status, 409);
  assert.equal((await pending).ok, true);
  assert.equal(run.isActive("%001"), false);
  assert.equal((await list("%001")).status, 429);
  assert.deepEqual(sent, ["/", "enter", "esc"]);
  time += 2000;
  assert.equal((await list("%1")).ok, true);
});

test("cleanup preserves a foreign draft appearing after the action starts", async () => {
  let screen = claudeIdle;
  const keysSent = [];
  const run = createPaneSetting({
    inspect: async () => ({ pid: 7, name: "claude", status: "idle", screen }),
    read: async () => screen,
    pause: async () => {},
    press: async (_id, keys, _pane, expected) => {
      if (!expected(screen)) return false;
      keysSent.push(keys[0]);
      screen = claudeIdle.replace("❯ ", "❯ /model my draft");
      return true;
    },
  });
  assert.equal((await run({ paneId: "%1", kind: "model", value: "Sonnet" })).ok, false);
  assert.deepEqual(keysSent, ["/"]);
});

test("cleanup verifies the exact draft again before clearing it", async () => {
  let screen = claudeIdle;
  const keysSent = [];
  const run = createPaneSetting({
    inspect: async () => ({ pid: 7, name: "claude", status: "idle", screen }),
    read: async () => screen,
    pause: async () => {},
    press: async (_id, keys, _pane, expected) => {
      if (keys[0] === "ctrl+u") screen = claudeIdle.replace("❯ ", "❯ new draft");
      if (!expected(screen)) return false;
      keysSent.push(keys[0]);
      screen = claudeIdle.replace("❯ ", "❯ /model");
      return true;
    },
  });
  assert.equal((await run({ paneId: "%1", kind: "model", value: "Sonnet" })).ok, false);
  assert.deepEqual(keysSent, ["/"]);
});


test("Claude's slash menu may open above the composer", async () => {
  const { run, sent } = fixture("claude", "effort", {menuAbove:true});
  assert.deepEqual(await run("medium"), {ok:true, value:"medium"});
  assert.deepEqual(sent, ["/effort", "enter", "right", "s"]);
});

test("real Claude config accepts its dim hint with a custom bypass statusline, but refuses its draft", async () => {
  const read = name => readFileSync(new URL(`./fixtures/pane-prompt/claude-real-config-${name}.ansi`, import.meta.url), "utf8");
  const hint = fixture("claude", "effort", {start:{text:read("hint"),styled:true}});
  assert.deepEqual(await hint.run("?"), {ok:true,options:["low","medium","high"]});
  const draft = fixture("claude", "effort", {start:{text:read("draft"),styled:true}});
  assert.equal((await draft.run("high")).ok, false);
  assert.deepEqual(draft.sent, []);
});


test("a long Claude skill menu does not hide the selected model command from its composer", async () => {
  const {run,sent} = fixture("claude", "model", {longMenu:true});
  assert.equal((await run("?")).ok, true);
  assert.deepEqual(sent, ["/model", "enter", "esc"]);
});
