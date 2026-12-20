import test from "node:test";
import assert from "node:assert/strict";
import { canSeeChatDetail, GRANTABLE_SCOPES, requiredScope } from "./device-policy.mjs";

test("chat detail is available to owners, local non-devices and devices granted the detail scope", () => {
  assert.equal(canSeeChatDetail({ kind: "owner", local: false }), true);
  for (const kind of ["open", "trusted"]) {
    assert.equal(canSeeChatDetail({ kind, local: true }), true);
    assert.equal(canSeeChatDetail({ kind, local: false }), false);
  }
  assert.equal(canSeeChatDetail({ kind: "device", local: false, device: { scopes: ["read", "detail"] } }), true);
  assert.equal(canSeeChatDetail({ kind: "device", local: false, device: { scopes: ["read", "run", "terminal"] } }), false);
});

test("chat detail is refused when there is no context at all", () => {
  assert.equal(canSeeChatDetail(undefined), false);
  assert.equal(canSeeChatDetail(null), false);
});

test("chat detail fails closed for missing or malformed device scopes", () => {
  for (const device of [undefined, null, {}, { scopes: null }, { scopes: "detail" },
    { scopes: { detail: true } }, { scopes: [["detail"]] }, { scopes: ["detail", null] }]) {
    assert.equal(canSeeChatDetail({ kind: "device", local: false, device }), false);
  }
});

test("only local method/path pairs grant device scopes", () => {
  assert.deepEqual(GRANTABLE_SCOPES, ["read", "run", "terminal", "detail"]);
  for (const [method, scope, names] of [
    ["GET", "read", ["status", "agents", "pane", "chat", "pane-explain", "pane-stream", "pane-live", "wait", "chats", "chat-events"]],
    ["POST", "run", ["send", "prompt-wait", "key", "pane-setting", "pane-live-input", "pane-live-resize", "chat-prompt", "chat-cancel", "chat-permission", "chat-config"]],
    ["GET", "terminal", ["resumable"]],
    ["POST", "terminal", ["launch", "pane-resize", "chat-start", "chat-resume"]],
  ]) {
    for (const name of names) {
      const path = "/api/" + name;
      assert.equal(requiredScope(method, path, new URLSearchParams("id=a")), scope);
      assert.equal(requiredScope(method === "GET" ? "POST" : "GET", path), "owner");
      for (const query of ["host=", "host=x", "host=&host=x"]) {
        assert.equal(requiredScope(method, path, new URLSearchParams(query)), "owner");
      }
    }
  }
});

test("privileged, unknown and lookalike routes fail closed", () => {
  for (const route of ["fs/read", "fs/raw", "fs/list", "fs/write", "fs/upload", "upload", "web-start",
    "network", "hosts", "kill", "chat-close", "devices", "update-fleet", "broadcast", "future", "pane/", "pane/stream"]) {
    for (const method of ["GET", "POST"]) assert.equal(requiredScope(method, "/api/" + route), "owner");
  }
});
