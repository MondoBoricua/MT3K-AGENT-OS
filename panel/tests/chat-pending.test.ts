import test from "node:test";
import assert from "node:assert/strict";
import { reconcile } from "../src/lib/chat-pending.ts";

test("one matching user item clears only the first pending copy", () => {
  assert.deepEqual(reconcile(["hola","otro","hola"], [
    {role:"assistant",text:"hola"}, {role:"user",text:" hola "}
  ]), ["otro","hola"]);
});
