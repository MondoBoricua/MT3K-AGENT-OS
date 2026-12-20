import assert from "node:assert/strict";
import test from "node:test";
import { parseEmbedQuery } from "../src/lib/embed-query.ts";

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
