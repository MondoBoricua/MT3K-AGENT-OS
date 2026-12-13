import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRow, PaneRef } from "../src/lib/api.ts";
import {
  AGENTS_SPACES_SEL_KEY,
  basenamePath,
  buildHostGroups,
  buildStatusGroups,
  orderSessionsWithNesting,
  resolveParentKeys,
  compareSessions,
  flattenSessions, sessionScope,
  folderAccentColor,
  folderHasBlocked,
  folderInitial,
  formatAgo,
  hostDisplayLabel,
  hostKeyOf,
  parseSelectionToken,
  resolveSelectedSession,
  selectionToken,
  sessionDisplayName,
  searchSessions,
  sortSessions,
} from "../src/lib/agents-spaces.ts";
import { parseAgentsLayout, AGENTS_LAYOUT_KEY } from "../src/lib/agents-layout.ts";

const pane = (id: string, cwd: string, extra: Partial<PaneRef> = {}): PaneRef => ({
  paneId: id,
  label: id,
  window: "w",
  cwd,
  ...extra,
});

const agent = (id: string, host: string | undefined, panes: PaneRef[]): AgentRow => ({
  id,
  name: id,
  online: true,
  running: panes.length > 0,
  host,
  panes,
});

test("agents layout key and parser default to spaces", () => {
  assert.equal(AGENTS_LAYOUT_KEY, "mt3k.agentsLayout");
  assert.equal(parseAgentsLayout(null), "spaces");
  assert.equal(parseAgentsLayout("classic"), "classic");
  assert.equal(parseAgentsLayout("spaces"), "spaces");
  assert.equal(parseAgentsLayout("nope"), "spaces");
});

test("basename and host labels", () => {
  assert.equal(basenamePath("/foo/bar/baz"), "baz");
  assert.equal(basenamePath("/foo/bar/"), "bar");
  assert.equal(hostKeyOf({ host: "oracle" }), "oracle");
  assert.equal(hostKeyOf({}), "local");
  assert.equal(hostDisplayLabel("local"), "This computer");
  assert.equal(hostDisplayLabel("o2"), "o2");
});

test("folder color and initial are stable", () => {
  assert.equal(folderInitial("spaces"), "S");
  assert.equal(folderInitial(""), "?");
  const c1 = folderAccentColor("my-repo");
  const c2 = folderAccentColor("my-repo");
  assert.equal(c1, c2);
  assert.match(c1, /^hsl\(\d+ /);
});

test("session sort order blocked before idle by name", () => {
  const a = { agent: agent("a", undefined, []), pane: pane("1", "/p/x", { status: "idle", name: "zulu" }) };
  const b = { agent: agent("b", undefined, []), pane: pane("2", "/p/y", { status: "blocked", name: "alpha" }) };
  const c = { agent: agent("c", undefined, []), pane: pane("3", "/p/z", { status: "idle", name: "alpha" }) };
  const sorted = sortSessions([a, b, c]);
  assert.deepEqual(
    sorted.map((s) => s.pane.paneId),
    ["2", "3", "1"],
  );
  assert.ok(compareSessions(b, a) < 0);
});

test("buildHostGroups groups by host then folder", () => {
  const agents: AgentRow[] = [
    agent("claude", "o2", [pane("p1", "/work/a", { status: "working" })]),
    agent("codex", undefined, [pane("p2", "/home/b", { waiting: true }), pane("p3", "/home/b", { status: "idle" })]),
  ];
  const groups = buildHostGroups(agents);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].hostKey, "local");
  assert.equal(groups[0].folders.length, 1);
  assert.equal(groups[0].folders[0].basename, "b");
  assert.equal(groups[0].folders[0].sessions.length, 2);
  assert.equal(folderHasBlocked(groups[0].folders[0].sessions), true);
  assert.equal(groups[1].hostKey, "o2");
  assert.equal(groups[1].folders[0].basename, "a");
});

test("resolveParentKeys: padre presente, ausente, nieto, ciclo y otro host", () => {
  const parent = { agent: agent("a", undefined, []), pane: pane("hc:t1", "/w", { status: "working" }) };
  const child = {
    agent: agent("b", undefined, []),
    pane: pane("hc:t2", "/w/x", { status: "idle", parentPaneId: "hc:t1" }),
  };
  const grand = {
    agent: agent("c", undefined, []),
    pane: pane("hc:t3", "/w", { status: "blocked", parentPaneId: "hc:t2" }),
  };
  const orphan = {
    agent: agent("d", undefined, []),
    pane: pane("hc:t9", "/z", { parentPaneId: "hc:gone" }),
  };
  const localParent = { agent: agent("loc", undefined, []), pane: pane("hc:t1", "/local") };
  const remoteMisParent = {
    agent: agent("e", "fold", []),
    pane: pane("hc:t2", "/other", { parentPaneId: "hc:t1" }),
  };
  const a = { agent: agent("x", undefined, []), pane: pane("hc:ta", "/a", { parentPaneId: "hc:tb" }) };
  const b = { agent: agent("y", undefined, []), pane: pane("hc:tb", "/b", { parentPaneId: "hc:ta" }) };
  const all = [parent, child, grand, orphan, localParent, remoteMisParent, a, b];
  const keys = resolveParentKeys(all);
  assert.equal(keys.get("local|hc:t2"), "local|hc:t1");
  assert.equal(keys.get("local|hc:t3"), "local|hc:t2");
  assert.equal(keys.get("local|hc:t9"), null);
  assert.equal(keys.get("fold|hc:t2"), null);
  assert.equal(keys.get("local|hc:ta"), null);
  assert.equal(keys.get("local|hc:tb"), null);
});

test("buildStatusGroups nests child under parent status group and order", () => {
  const parent = { agent: agent("claude", undefined, []), pane: pane("hc:t1", "/os", { status: "working", name: "MT3K" }) };
  const child = {
    agent: agent("codex", undefined, []),
    pane: pane("hc:t2", "/other", { status: "idle", name: "pairing", parentPaneId: "hc:t1" }),
  };
  const groups = buildStatusGroups([parent, child]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Trabajando");
  assert.deepEqual(
    groups.map((g) => g.sessions.map((s) => [s.pane.paneId, s.nestDepth])),
    [[["hc:t1", 0], ["hc:t2", 1]]],
  );
});

test("buildStatusGroups: tres niveles con estados distintos van al grupo del raíz", () => {
  const p = { agent: agent("a", undefined, []), pane: pane("hc:t1", "/w", { status: "working" }) };
  const c = {
    agent: agent("b", undefined, []),
    pane: pane("hc:t2", "/w", { status: "idle", parentPaneId: "hc:t1" }),
  };
  const g = {
    agent: agent("c", undefined, []),
    pane: pane("hc:t3", "/w", { status: "blocked", parentPaneId: "hc:t2" }),
  };
  const groups = buildStatusGroups([p, c, g]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].status, "working");
  assert.deepEqual(
    groups[0].sessions.map((s) => [s.pane.paneId, s.nestDepth]),
    [["hc:t1", 0], ["hc:t2", 1], ["hc:t3", 2]],
  );
});

test("orderSessionsWithNesting caps indent at two levels", () => {
  const p = { agent: agent("a", undefined, []), pane: pane("hc:p", "/a", { status: "working" }) };
  const c = { agent: agent("b", undefined, []), pane: pane("hc:c", "/b", { parentPaneId: "hc:p" }) };
  const g = { agent: agent("c", undefined, []), pane: pane("hc:g", "/c", { parentPaneId: "hc:c" }) };
  const keys = resolveParentKeys([p, c, g]);
  const ordered = orderSessionsWithNesting([p, c, g], keys);
  assert.deepEqual(ordered.map((s) => [s.pane.paneId, s.nestDepth]), [["hc:p", 0], ["hc:c", 1], ["hc:g", 2]]);
});

test("buildStatusGroups emits ordered sections with counts", () => {
  const sessions = sortSessions([
    { agent: agent("a", undefined, []), pane: pane("1", "/x", { status: "idle" }) },
    { agent: agent("b", undefined, []), pane: pane("2", "/y", { status: "blocked" }) },
    { agent: agent("c", undefined, []), pane: pane("3", "/z", { status: "idle" }) },
  ]);
  const groups = buildStatusGroups(sessions);
  assert.deepEqual(
    groups.map((g) => [g.title, g.sessions.length]),
    [
      ["Esperando", 1],
      ["Idle", 2],
    ],
  );
});

test("selection token round-trip and resolve", () => {
  const ag = agent("claude", "o2", [pane("pane-9", "/proj")]);
  const sess = { agent: ag, pane: ag.panes![0] };
  const tok = selectionToken(ag, "pane-9");
  assert.equal(tok, "o2:claude|pane-9");
  assert.deepEqual(parseSelectionToken(tok), { agentKey: "o2:claude", paneId: "pane-9" });
  assert.equal(AGENTS_SPACES_SEL_KEY, "mt3k.agentsSpacesSel");
  assert.equal(resolveSelectedSession(tok, [sess])?.pane.paneId, "pane-9");
  assert.equal(resolveSelectedSession("bad", [sess])?.pane.paneId, "pane-9");
  assert.equal(resolveSelectedSession(null, []), null);
});

test("sessionDisplayName prefers pane name then basename", () => {
  const s1 = { agent: agent("a", undefined, []), pane: pane("1", "/foo/bar", { name: "feat" }) };
  const s2 = { agent: agent("a", undefined, []), pane: pane("2", "/foo/bar") };
  assert.equal(sessionDisplayName(s1), "feat");
  assert.equal(sessionDisplayName(s2), "bar");
});
test("attachUploadName keeps real names and gives pasted files an extension", async () => {
  const { attachUploadName } = await import("../src/lib/attach-kind.ts");
  assert.equal(attachUploadName("foto.JPG", "image/jpeg", "image"), "foto.JPG");
  assert.equal(attachUploadName("", "image/png", "image"), "screenshot.png");
  assert.equal(attachUploadName("", "image/jpeg", "image"), "screenshot.jpg");
  assert.equal(attachUploadName("image", "image/webp", "image"), "image.webp");
  assert.equal(attachUploadName("", "application/pdf", "pdf"), "documento.pdf");
  assert.equal(attachUploadName("", "audio/mp4", "audio"), "audio.m4a");
});

test("formatAgo: elapsed time boundaries and clock skew", () => {
  const now = 1795895129226;
  for (const [elapsed, expected] of [
    [-60_001, ""], [-60_000, "ahora"], [0, "ahora"], [59_999, "ahora"],
    [60_000, "1m"], [300_000, "5m"], [3_599_999, "59m"],
    [3_600_000, "1h"], [10_800_000, "3h"], [86_399_999, "23h"],
    [86_400_000, "1d"], [172_800_000, "2d"],
  ] as const) assert.equal(formatAgo(now - elapsed, now), expected);
  for (const active of [undefined, NaN, Infinity, 0, -1]) assert.equal(formatAgo(active, now), "");
});

test("waiting queue matches both host and exact folder and never widens an empty scope", () => {
  const local = agent("a", undefined, [pane("a", "/work", { waiting: true })]);
  const remote = agent("b", "fold", [
    pane("b", "/work", { status: "blocked" }),
    pane("c", "/work/sub", { waiting: true }),
    pane("d", "/work", { waiting: true, status: "working" }),
  ]);
  const all = flattenSessions([local, remote]);
  const scope = { hostKey: "fold", cwd: "/work" };
  assert.equal(sessionScope(all, null).waiting.length, 3);
  assert.deepEqual(sessionScope(all, scope).waiting.map(s => s.pane.paneId), ["b"]);
  assert.equal(sessionScope(all, scope).listed.length, 2);
  assert.equal(sessionScope(all, { ...scope, cwd: "/gone" }).listed.length, 0);
});

test("session search combines host, path, title and agent, preserving status order", () => {
  const sessions = flattenSessions([
    agent("codex", "fold", [pane("p1", "/apps/café", { name: "Roadmap", title: "Revisión visual" })]),
    agent("shell", undefined, [pane("p2", "/apps/café", { status: "blocked" })]),
  ]);
  assert.deepEqual(searchSessions(sessions, " CAFE "), sessions);
  assert.deepEqual(searchSessions(sessions, "fold visual road CODEX").map(s => s.pane.paneId), ["p1"]);
  assert.deepEqual(searchSessions(sessions, "local /apps").map(s => s.pane.paneId), ["p2"]);
  assert.deepEqual(searchSessions(sessions, "fold p2"), []);
  assert.deepEqual(searchSessions(sessions, "   "), sessions);
});
