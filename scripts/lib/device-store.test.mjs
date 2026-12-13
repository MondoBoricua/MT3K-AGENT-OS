import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { createDevices } from "./devices.mjs";
import { createFileStore, createMemoryStore } from "./device-store.mjs";

function file(t) {
  const dir = mkdtempSync(join(tmpdir(), "panel-devices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "devices.json");
}
const unavailable = { code: "store_unavailable" };

test("both stores isolate reads and roll back invalid or interrupted updates", (t) => {
  for (const store of [createMemoryStore(), createFileStore(file(t))]) {
    const initial = store.read();
    store.read().devices.push({});
    assert.throws(() => store.update((s) => s.devices.push({})), unavailable);
    assert.throws(() => store.update(() => store.update(() => {})), unavailable);
    assert.throws(() => store.update(async () => {}), unavailable);
    assert.deepEqual(store.read(), initial);
  }
});

test("independent writers cannot overlap, file is private and tokens survive a reopen", (t) => {
  const path = file(t);
  const store = createFileStore(path);
  const other = createFileStore(path);
  store.update(() => assert.throws(() => other.update(() => {}), unavailable));
  const api = createDevices({ store });
  const { code } = api.createPairing();
  assert.ok(!readFileSync(path, "utf8").includes(code));
  const { token, deviceId } = createDevices({ store: other }).redeem(code, "tablet", "local");
  assert.ok(!readFileSync(path, "utf8").includes(token));
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(path, "..")), ["devices.json"]);
  assert.equal(api.authenticate(token).id, deviceId);
  assert.throws(() => api.redeem(code), { code: "pairing_invalid" });
  api.revoke(deviceId);
  assert.equal(createDevices({ store: createFileStore(path) }).authenticate(token), null);
  rmSync(path);
  assert.throws(() => store.read(), unavailable);
});

test("corrupt data stays untouched and does not authorize", (t) => {
  const path = file(t);
  const api = createDevices({ store: createFileStore(path) });
  for (const raw of ["{", "null", "{}", '{"version":1,"devices":[{}],"pairings":[]}']) {
    writeFileSync(path, raw);
    assert.throws(() => api.authenticate("token"), unavailable);
    assert.throws(() => api.createPairing(), unavailable);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
});

test("two worker threads redeeming one offer persist a single winner", async (t) => {
  const path = file(t);
  const api = createDevices({ store: createFileStore(path) });
  const { code } = api.createPairing();
  const workerData = {
    path, code, devices: new URL("./devices.mjs", import.meta.url).href,
    store: new URL("./device-store.mjs", import.meta.url).href,
  };
  const attempt = () => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData: data } = require("node:worker_threads");
      Promise.all([import(data.devices), import(data.store)]).then(([devices, stores]) => {
        const api = devices.createDevices({ store: stores.createFileStore(data.path) });
        parentPort.once("message", () => {
          try { parentPort.postMessage(api.redeem(data.code, "phone", "local").deviceId); }
          catch (e) { parentPort.postMessage(e.code); }
        });
        parentPort.postMessage("ready");
      });
    `, { eval: true, workerData });
    worker.on("error", reject);
    worker.once("message", () => resolve(worker));
  });
  const workers = await Promise.all([attempt(), attempt()]);
  const results = await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("message", resolve);
    worker.postMessage("redeem");
  })));
  const { devices, pairings } = api.list();
  assert.equal(devices.length, 1);
  assert.equal(pairings.length, 0);
  assert.equal(results.filter((id) => id === devices[0].id).length, 1);
  assert.ok(results.some((r) => ["pairing_invalid", "store_unavailable"].includes(r)));
});

test("a failed write never consumes the offer and another instance sees revocation", (t) => {
  const path = file(t);
  const api = createDevices({ store: createFileStore(path) });
  const peer = createDevices({ store: createFileStore(path) });
  const { code } = api.createPairing();
  const before = readFileSync(path, "utf8");
  writeFileSync(path + ".lock", "busy", { flag: "wx" });
  assert.throws(() => peer.redeem(code, "phone", "local"), unavailable);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(readFileSync(path + ".lock", "utf8"), "busy");
  rmSync(path + ".lock");
  const { deviceId, token } = peer.redeem(code, "phone", "local");
  const resource = "GET /api/pane-stream?id=abc";
  const ticket = api.issueTicket(deviceId, resource);
  peer.revoke(deviceId);
  assert.equal(api.consumeTicket(ticket, resource), null);
  assert.equal(api.authenticate(token), null);
});
