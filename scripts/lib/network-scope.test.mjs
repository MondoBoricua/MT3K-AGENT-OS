import test from "node:test";
import assert from "node:assert/strict";
import { NETWORK_SCOPES, isLoopbackAddress, networkUrls, resolveNetworkScope, resolveExistingNetworkScope } from "./network-scope.mjs";

test("NETWORK_SCOPES contiene lan y local", () => {
  assert.deepEqual(NETWORK_SCOPES, ["lan", "local"]);
});

test("resolveNetworkScope: tabla completa env (1 / 0 / ausente) × archivo (lan / local / corrupto / ausente)", () => {
  const files = {
    lan: '{"scope":"lan"}',
    local: '{"scope":"local"}',
    corrupt: "{not-json",
    weird: '{"scope":"wan"}',
    wrongType: '{"scope":123}',
    emptyObj: "{}",
    array: "[]",
    nullJson: "null",
    emptyStr: "",
    missing: undefined,
    nullVal: null,
  };

  // env === "1" siempre fuerza local
  for (const [label, raw] of Object.entries(files)) {
    assert.deepEqual(resolveNetworkScope(raw, "1"), { scope: "local", forced: true }, `env=1, file=${label}`);
  }

  // env === "0" siempre fuerza lan
  for (const [label, raw] of Object.entries(files)) {
    assert.deepEqual(resolveNetworkScope(raw, "0"), { scope: "lan", forced: true }, `env=0, file=${label}`);
  }

  // env ausente u otros valores: manda el archivo si es válido, si no lan
  for (const env of [undefined, null, "", "true", "false", "2"]) {
    assert.deepEqual(resolveNetworkScope(files.lan, env), { scope: "lan", forced: false }, `env=${String(env)}, file=lan`);
    assert.deepEqual(resolveNetworkScope(files.local, env), { scope: "local", forced: false }, `env=${String(env)}, file=local`);
    for (const bad of ["corrupt", "weird", "wrongType", "emptyObj", "array", "nullJson", "emptyStr", "missing", "nullVal"]) {
      assert.deepEqual(resolveNetworkScope(files[bad], env), { scope: "lan", forced: false }, `env=${String(env)}, file=${bad}`);
    }
  }
});

test("isLoopbackAddress: acepta 127.0.0.0/8, ::1 y ::ffff:127.x.x.x", () => {
  for (const addr of [
    "127.0.0.1",
    "127.0.0.0",
    "127.255.255.255",
    "127.1.2.3",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:127.255.0.42",
    "::FFFF:127.0.0.1",
  ]) {
    assert.equal(isLoopbackAddress(addr), true, addr);
  }
});

test("isLoopbackAddress: rechaza todo lo demás, incluido undefined", () => {
  for (const addr of [
    undefined,
    null,
    "",
    127,
    {},
    "localhost",
    "192.168.1.10",
    "10.0.0.1",
    "0.0.0.0",
    "::",
    "::2",
    "128.0.0.1",
    "127.0.0.256",
    "127.0.0",
    "127.0.0.1.1",
    "127.0.0.1 ",
    " 127.0.0.1",
    "::ffff:192.168.1.1",
    "::ffff:127.0.0.999",
    "::ffff:128.0.0.1",
  ]) {
    assert.equal(isLoopbackAddress(addr), false, String(addr));
  }
});

test("networkUrls: devuelve URLs IPv4 no internas en lan y vacío en local", () => {
  const ifaces = {
    lo0: [
      { address: "127.0.0.1", family: "IPv4", internal: true },
      { address: "::1", family: "IPv6", internal: true },
    ],
    en0: [
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: "192.168.1.50", family: "IPv4", internal: false },
    ],
    utun0: [
      { address: "10.10.10.2", family: "IPv4", internal: false },
    ],
  };
  assert.deepEqual(networkUrls(ifaces, 4288, "lan"), ["http://192.168.1.50:4288", "http://10.10.10.2:4288"]);
  assert.deepEqual(networkUrls(ifaces, 4288, "local"), []);
});

test("resolveExistingNetworkScope: archivo presente pero ilegible o corrupto falla cerrado", async () => {
  const { resolveExistingNetworkScope: r } = await import("./network-scope.mjs");
  assert.deepEqual(r('{"scope":"lan"}', undefined), { scope: "lan", forced: false });
  assert.deepEqual(r('{"scope":"local"}', undefined), { scope: "local", forced: false });
  for (const bad of [null, "", "{not-json", "{}", '{"scope":"wan"}', "[]", "null"]) {
    assert.deepEqual(r(bad, undefined), { scope: "local", forced: false }, String(bad));
    assert.deepEqual(r(bad, "0"), { scope: "lan", forced: true }, String(bad));
    assert.deepEqual(r(bad, "1"), { scope: "local", forced: true }, String(bad));
  }
});
