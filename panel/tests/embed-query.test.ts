import assert from "node:assert/strict";
import test from "node:test";
import { findEmbeddedAgent, parseEmbedQuery } from "../src/lib/embed-query.ts";

test("only embed=1 enables the embedded viewer", () => {
  for (const query of ["", "?pane=hc:t1b6", "?embed=0", "?embed=true"]) {
    assert.equal(parseEmbedQuery(query), null);
  }
});

test("decodes pane IDs and optional federated hosts", () => {
  assert.deepEqual(parseEmbedQuery("?embed=1&pane=hc%3At1b6"), { paneId: "hc:t1b6", host: null });
  assert.deepEqual(parseEmbedQuery("?embed=1&pane=%2512&host=remote"), { paneId: "%12", host: "remote" });
});

test("keeps embed mode active with a missing or blank pane", () => {
  for (const query of ["?embed=1", "?embed=1&pane=%20&host="]) {
    assert.deepEqual(parseEmbedQuery(query), { paneId: "", host: null });
  }
});

test("prefers a local pane unless the address specifies a host", () => {
  const local = { panes: [{ paneId: "hc:one" }] };
  const remote = { host: "remote", panes: [{ paneId: "hc:one" }] };
  const agents = [remote, local];
  assert.equal(findEmbeddedAgent(agents, { paneId: "hc:one", host: null }), local);
  assert.equal(findEmbeddedAgent(agents, { paneId: "hc:one", host: "remote" }), remote);
  assert.equal(findEmbeddedAgent(agents, { paneId: "hc:one", host: "other" }), undefined);
});

test("falls back only to an unambiguous federated agent", () => {
  const remote = { host: "remote", panes: [{ paneId: "hc:one" }] };
  const other = { host: "other", panes: [{ paneId: "hc:two" }] };
  const query = { paneId: "hc:one", host: null };
  assert.equal(findEmbeddedAgent([other, remote], query), remote);
  assert.equal(findEmbeddedAgent([other], query), undefined);
  assert.equal(findEmbeddedAgent([remote, { ...remote, host: "second" }], query), undefined);
});
