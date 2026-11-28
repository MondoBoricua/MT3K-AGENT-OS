import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenOptionsForScope, relistenServer } from "./network-relisten.mjs";
import { NETWORK_SCOPES, isLoopbackAddress, resolveNetworkScope } from "./network-scope.mjs";

function writeScopeAtomic(filePath, scope) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ scope }, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

test("integración: servidor real con data/ temporal cambia lan → local → lan y sigue aceptando loopback", async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "mt3k-netscope-"));
  const dataDir = join(tmpRoot, "data");
  const networkFile = join(dataDir, "network.json");

  let currentScope = resolveNetworkScope(undefined, undefined).scope;
  assert.equal(currentScope, "lan");

  let port = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/network" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, scope: currentScope, canChange: isLoopbackAddress(req.socket?.remoteAddress) }));
      return;
    }
    if (url.pathname === "/api/network" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { scope } = JSON.parse(raw || "{}");
        if (!NETWORK_SCOPES.includes(scope)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, err: "scope inválido" }));
          return;
        }
        writeScopeAtomic(networkFile, scope);
        currentScope = resolveNetworkScope(readFileSync(networkFile, "utf8"), undefined).scope;
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true, scope: currentScope }));
        res.once("finish", () => {
          setImmediate(() => {
            void relistenServer({ server, port, scope: currentScope, label: "test-main", retryDelayMs: 30 });
          });
        });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenOptionsForScope(0, currentScope), resolve);
    });
    port = server.address().port;
    assert.ok(port > 0);
    assert.notEqual(server.address().address, "127.0.0.1");

    // 1. Estado inicial lan accesible por loopback
    const r1 = await fetch(`http://127.0.0.1:${port}/api/network`);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { ok: true, scope: "lan", canChange: true });

    // 2. Cambiar lan -> local
    const p1 = await fetch(`http://127.0.0.1:${port}/api/network`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "local" }),
    });
    assert.equal(p1.status, 200);
    assert.deepEqual(await p1.json(), { ok: true, scope: "local" });

    // Esperar a que el re-listen termine y enlace 127.0.0.1
    for (let i = 0; i < 40; i++) {
      if (server.listening && server.address()?.address === "127.0.0.1") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(server.address().address, "127.0.0.1");

    const r2 = await fetch(`http://127.0.0.1:${port}/api/network`);
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { ok: true, scope: "local", canChange: true });

    // 3. Cambiar local -> lan
    const p2 = await fetch(`http://127.0.0.1:${port}/api/network`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "lan" }),
    });
    assert.equal(p2.status, 200);
    assert.deepEqual(await p2.json(), { ok: true, scope: "lan" });

    for (let i = 0; i < 40; i++) {
      if (server.listening && server.address()?.address !== "127.0.0.1") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.notEqual(server.address().address, "127.0.0.1");

    const r3 = await fetch(`http://127.0.0.1:${port}/api/network`);
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { ok: true, scope: "lan", canChange: true });
    assert.equal(JSON.parse(readFileSync(networkFile, "utf8")).scope, "lan");
  } finally {
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("relistenServer: reintenta ante EADDRINUSE y se recupera cuando el puerto queda libre", async () => {
  const blocker = createServer();
  const target = createServer();
  const errors = [];
  const log = { error: (msg) => errors.push(msg) };

  await new Promise((resolve) => blocker.listen({ port: 0, host: "127.0.0.1" }, resolve));
  const port = blocker.address().port;

  // Liberar el puerto bloqueado tras 50ms para que el reintento tenga éxito
  setTimeout(() => blocker.close(), 50);

  try {
    const res = await relistenServer({
      server: target,
      port,
      scope: "local",
      label: "retry-test",
      retries: 5,
      retryDelayMs: 40,
      log,
    });
    assert.equal(res.ok, true);
    assert.equal(target.listening, true);
    assert.equal(target.address().address, "127.0.0.1");
    assert.ok(errors.length >= 1, "debe registrar el fallo inicial en consola");
  } finally {
    await new Promise((resolve) => (blocker.listening ? blocker.close(resolve) : resolve()));
    await new Promise((resolve) => (target.listening ? target.close(resolve) : resolve()));
  }
});

test("closeServer corta también un socket crudo que nunca termina (túnel)", async () => {
  const { createServer } = await import("node:http");
  const net = await import("node:net");
  const { trackSockets, closeServer } = await import("./network-relisten.mjs");
  const server = createServer(() => {});
  server.on("upgrade", () => { /* túnel abierto: nadie lo cierra */ });
  trackSockets(server);
  await new Promise((r) => server.listen({ port: 0, host: "127.0.0.1" }, r));
  const { port } = server.address();
  const client = net.connect(port, "127.0.0.1");
  await new Promise((r) => client.once("connect", r));
  client.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  await new Promise((r) => setTimeout(r, 100));
  const closed = new Promise((r) => client.once("close", r));
  const started = Date.now();
  await closeServer(server);
  await closed;
  assert.ok(Date.now() - started < 2500, "no debe esperar al timeout");
  assert.equal(server.listening, false);
});
