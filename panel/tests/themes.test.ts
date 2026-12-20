import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { isThemeId, resolveTheme } from "../src/lib/themes.ts";
import { hexRelativeLuminance } from "../src/lib/terminal-canvas-bg.ts";

test("validates known theme IDs and falls back", () => {
  for (const id of ["neon", "navy", "graphite"]) assert.ok(isThemeId(id));
  assert.equal(isThemeId("constructor"), false);
  assert.equal(resolveTheme("", "bogus"), "neon");
});

test("first-paint script honors storage and validated embed overrides", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const bootstrap = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  for (const [search, stored, expected] of [
    ["", "graphite", "graphite"],
    ["?theme=navy", "graphite", "graphite"],
    ["?embed=1&theme=navy", "graphite", "navy"],
    ["?embed=1&theme=invalid", "graphite", "graphite"],
    ["", null, "neon"],
  ] as const) {
    const dataset: Record<string, string> = {};
    runInNewContext(bootstrap, {
      URLSearchParams, location: { search }, localStorage: { getItem: () => stored },
      document: { documentElement: { dataset }, querySelector: () => ({}) },
    });
    assert.equal(resolveTheme(search, stored), expected);
    assert.equal(dataset.theme, expected);
  }
});

test("alternate palette text roles have at least 4.5:1 contrast", () => {
  const css = readFileSync(new URL("../src/styles/themes.css", import.meta.url), "utf8");
  for (const id of ["graphite", "navy"]) {
    const block = css.split(`html[data-theme="${id}"] {`)[1].split("}")[0];
    const color = (role: string) => block.match(new RegExp(`--${role}: (#[a-f0-9]{6});`))![1];
    for (const role of ["text", "muted", "accent", "success", "warning", "error"]) {
      const ratio = (hexRelativeLuminance(color(role)) + .05) / (hexRelativeLuminance(color("ink-850")) + .05);
      assert.ok(ratio >= 4.5, `${id} ${role}: ${ratio}`);
      console.log(`${id} ${role}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("Neón keeps the original panel color functions and precision", () => {
  const css = readFileSync(new URL("../src/styles/themes.css", import.meta.url), "utf8");
  const neon = css.split("}")[0];
  for (const [role, value] of Object.entries({
    "ink-900": "oklch(13% 0.012 270)",
    "ink-850": "oklch(16% 0.015 270)",
    "ink-800": "oklch(19% 0.018 270)",
    "ink-700": "oklch(24% 0.02 270)",
    "ink-line": "oklch(100% 0 0 / 0.1)",
    accent: "oklch(62% 0.23 25)",
    "accent-bright": "oklch(68% 0.25 25)",
    text: "oklch(95% 0.01 260)",
    "terminal-selection": "rgba(255, 255, 255, 0.3)",
  })) assert.ok(neon.includes(`--${role}: ${value};`), role);
});
