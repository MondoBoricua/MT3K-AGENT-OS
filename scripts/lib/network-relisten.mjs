// Re-listen de servidores HTTP/HTTPS al cambiar el alcance de red (lan <-> local) sin matar el proceso.

/**
 * Opciones para `server.listen(...)` según el alcance:
 * - `"local"` → `{ port, host: "127.0.0.1" }`
 * - `"lan"`   → `{ port }` (todas las interfaces)
 */
export function listenOptionsForScope(port, scope) {
  return scope === "local" ? { port, host: "127.0.0.1" } : { port };
}

/** Cierra el listener y fuerza el cierre de conexiones abiertas (keep-alive). */
export function closeServer(server) {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
}

function listenOnce(server, port, scope) {
  return new Promise((resolve, reject) => {
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(server.address());
    };
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    server.once("listening", onListening);
    server.once("error", onError);
    try {
      server.listen(listenOptionsForScope(port, scope));
    } catch (err) {
      server.removeListener("listening", onListening);
      server.removeListener("error", onError);
      reject(err);
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Cierra `server` y vuelve a escuchar con `scope`. Si `listen` falla (p. ej. EADDRINUSE),
 * reintenta con backoff corto y deja el error en consola; nunca falla en silencio.
 */
export async function relistenServer({
  server,
  port,
  scope,
  label = "server",
  retries = 5,
  retryDelayMs = 150,
  log = console,
  onListening,
}) {
  await closeServer(server);
  let lastErr = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const addr = await listenOnce(server, port, scope);
      if (typeof onListening === "function") onListening(addr);
      return { ok: true, address: addr };
    } catch (err) {
      lastErr = err;
      log?.error?.(`[network] ${label} listen(${scope}, :${port}) intento ${attempt}/${retries + 1} falló: ${err?.code || err?.message || err}`);
      if (attempt <= retries) {
        await sleep(retryDelayMs * attempt);
      }
    }
  }
  log?.error?.(`[network] ${label} no pudo volver a escuchar en :${port} (${scope}): ${lastErr?.code || lastErr?.message || lastErr}`);
  return { ok: false, err: lastErr };
}

/**
 * Cola serializada para re-escuchar uno o varios servidores en orden sin carreras
 * si llegan peticiones seguidas.
 */
export function createRelistenQueue() {
  let chain = Promise.resolve();
  return function enqueue(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}
