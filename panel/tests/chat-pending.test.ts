import test from "node:test";
import assert from "node:assert/strict";
import { parseHistory, pollDelay, reconcile } from "../src/lib/chat-pending.ts";

test("one matching user item clears only the first pending copy", () => {
  assert.deepEqual(reconcile(["hola","otro","hola"], [
    {role:"assistant",text:"hola"}, {role:"user",text:" hola "}
  ]), ["otro","hola"]);
});

test("untrusted host responses are shape checked and bounded", () => {
  const base = {available:true, reset:true, cursor:"ok", model:1};
  const item = {role:"user",text:"hi"};
  for (const items of [5, [null], [{...item,text:1}], [{...item,name:2}], [{...item,role:"thinking"}], Array(101).fill(item)]) {
    assert.equal(parseHistory({...base,items}), null);
  }
  const result = parseHistory({...base,items:[{...item,text:"x".repeat(13000),name:"a".repeat(100)}]});
  assert.equal(result?.items[0].text.length,12000);
  assert.equal(result?.items[0].name?.length,80);
  assert.equal(result?.model,undefined);
  assert.equal(parseHistory({...base,cursor:1,items:[]}),null);
});

test("unchanged cursors back off and new messages restore active polling", () => {
  assert.equal(pollDelay(1500,"a","a"),3000);
  assert.equal(pollDelay(12000,"a","a"),12000);
  assert.equal(pollDelay(12000,"a","b"),1500);
});
