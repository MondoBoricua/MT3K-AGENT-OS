import test from "node:test";
import assert from "node:assert/strict";
import { createDevices, DeviceError } from "./devices.mjs";
import { createMemoryStore } from "./device-store.mjs";

const resource = "GET /api/pane-stream?id=abc&fmt=lines";
function fixture() {
  let clock = 0;
  const store = createMemoryStore();
  const events = [];
  const api = createDevices({ store, now: () => clock, log: (...args) => events.push(args) });
  const pair = (scopes) => api.redeem(api.createPairing({ scopes }).code, "mobile", "::1");
  return { api, store, events, pair, advance: (ms) => { clock += ms; } };
}

test("default offer and device expose only public data, credentials are hashed", () => {
  const { api, store, events, advance } = fixture();
  const offer = api.createPairing({ label: "phone" });
  assert.match(offer.code, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.equal(offer.expiresAt, 600000);
  assert.deepEqual(offer.scopes, ["read"]);
  assert.equal(api.list().pairings.length, 1);
  assert.ok(!JSON.stringify([store.read(), api.list(), events]).includes(offer.code));
  offer.scopes.push("admin");
  const { token, deviceId } = api.redeem(offer.code, "", "::1");
  assert.equal(api.authenticate("bad"), null);
  advance(31000);
  const row = api.authenticate(token);
  assert.deepEqual(row, { id: deviceId, label: "phone", scopes: ["read"], createdAt: 0, lastSeenAt: 31000 });
  assert.deepEqual(api.list(), { devices: [row], pairings: [] });
  assert.match(store.read().devices[0].tokenHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify([store.read(), api.list(), events]).includes(token));
  row.scopes.push("run");
  assert.deepEqual(api.authenticate(token).scopes, ["read"]);
});

test("expiry, cancellation and TTL validation", () => {
  const { api, advance } = fixture();
  for (const ttlSeconds of [0, -1, 601, 1.5, NaN, "1"]) {
    assert.throws(() => api.createPairing({ ttlSeconds }), { code: "pairing_invalid" });
  }
  const cancelled = api.createPairing();
  api.cancelPairing(cancelled.id);
  assert.throws(() => api.redeem(cancelled.code), { code: "pairing_invalid" });
  const expired = api.createPairing({ ttlSeconds: 1 });
  advance(1000);
  assert.deepEqual(api.list().pairings, []);
  assert.throws(() => api.redeem(expired.code), { code: "pairing_expired" });
});

test("five failures lock only that normalized IP for one minute from failure five", () => {
  const { api, advance } = fixture();
  const offer = api.createPairing();
  for (let i = 0; i < 5; i++) {
    if (i === 4) advance(59000);
    assert.throws(() => api.redeem("?", "", "::ffff:192.0.2.1"), { code: "pairing_invalid" });
  }
  advance(59999);
  assert.throws(() => api.redeem(offer.code, "", "192.0.2.1"), { code: "rate_limited" });
  assert.throws(() => api.redeem("?", "", "192.0.2.2"), { code: "pairing_invalid" });
  advance(1);
  assert.ok(api.redeem(offer.code, "", "192.0.2.1").token);
});

test("only narrower grants, active stream notification, ticket invalidation and revoke", () => {
  const { api, pair } = fixture();
  for (const scopes of [["admin"], ["files-write"], ["unknown"], null, "read"]) {
    assert.throws(() => api.createPairing({ scopes }), { code: "scope_not_grantable" });
  }
  const { token, deviceId } = pair(["read", "run", "terminal"]);
  const calls = [];
  api.onRevoked(() => { throw new Error("listener failure"); });
  const unsubscribe = api.onRevoked((id) => calls.push(id));
  const ticket = api.issueTicket(deviceId, resource);
  api.setScopes(deviceId, ["read"]);
  assert.equal(api.consumeTicket(ticket, resource), null);
  assert.throws(() => api.setScopes(deviceId, ["read", "run"]), { code: "scope_not_grantable" });
  assert.deepEqual(api.authenticate(token).scopes, ["read"]);
  const next = api.issueTicket(deviceId, resource);
  api.revoke(deviceId);
  assert.equal(api.consumeTicket(next, resource), null);
  assert.equal(api.authenticate(token), null);
  assert.deepEqual(api.list().devices, []);
  assert.throws(() => api.revoke(deviceId), { code: "not_found" });
  unsubscribe();
  api.revoke(pair().deviceId);
  assert.deepEqual(calls, [deviceId, deviceId]);
});

test("tickets require read, bind exact resource, burn on mismatch, expire at 30s", () => {
  const { api, pair, advance } = fixture();
  const { deviceId } = pair();
  const issue = () => api.issueTicket(deviceId, resource);
  const wrong = issue();
  assert.equal(api.consumeTicket(wrong, resource + "&tick=1"), null);
  assert.equal(api.consumeTicket(wrong, resource), null);
  const valid = issue();
  const expired = issue();
  advance(29999);
  assert.equal(api.consumeTicket(valid, resource).id, deviceId);
  assert.equal(api.consumeTicket(valid, resource), null);
  advance(1);
  assert.equal(api.consumeTicket(expired, resource), null);
  assert.throws(() => api.issueTicket(pair(["run"]).deviceId, resource),
    (error) => error instanceof DeviceError && error.code === "scope_not_grantable");
});
