import test from "node:test";
import assert from "node:assert/strict";
import { mergeHistory, toolSummary, userBubble, parseHistory, pollDelay, reconcile } from "../src/lib/chat-pending.ts";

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

test("only unwrap one complete hc envelope and preserve exact inner text", () => {
  const msg = '<hc from="t19m">  hola\n<mundo> </hc>';
  assert.deepEqual(userBubble(msg),{from:"t19m",text:"  hola\n<mundo> "});
  for (const text of ["prefix"+msg,msg+"\n",msg+msg,msg.slice(0,-1),msg.replace("t19m","t-1"),
      msg.replace("hola",msg),msg.replace("t19m","T19M"),msg.replace('">','" extra>')]) {
    assert.deepEqual(userBubble(text),{text});
  }
});

test("consecutive tools across cursors count once and ignore result payloads", () => {
  const read = (items:unknown[])=>parseHistory({available:true,reset:false,cursor:"ok",items})!.items;
  const first = read([{role:"tool",text:"",tools:[["Bash",5],["Read",3]]}]);
  const next = read([{role:"result",text:"0 B"},{role:"tool",name:"Read",text:"secret"},
    {role:"tool",text:"",tools:[["Edit",3]]},{role:"user",text:"done"}]);
  const merged = mergeHistory(first,next);
  assert.equal(merged.length,2);
  assert.equal(toolSummary(merged[0].tools!), "12 herramientas: Bash ×5, Read ×4, Edit ×3");
  assert.equal(first[0].tools![1][1],3);
  assert.doesNotMatch(JSON.stringify(merged),/secret|0 B/);
  assert.equal(parseHistory({available:true,reset:false,cursor:"ok",items:[{role:"tool",text:"",tools:[[1,2]]}]}),null);
});
