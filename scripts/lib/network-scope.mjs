// Ajuste "Acceso al panel" (data/network.json): parte pura, sin disco ni sockets.
export const NETWORK_SCOPES = ["lan", "local"];

/**
 * Resuelve el alcance efectivo del servidor:
 * - `MT3K_LOCAL_ONLY === "1"` → `{ scope: "local", forced: true }`
 * - `MT3K_LOCAL_ONLY === "0"` → `{ scope: "lan", forced: true }`
 * - Si no, lee `rawFileText` (JSON `{"scope": "lan" | "local"}`); ausente, corrupto o valor fuera de la lista → `{ scope: "lan", forced: false }`.
 */
export function resolveNetworkScope(rawFileText, envValue) {
  if (envValue === "1") return { scope: "local", forced: true };
  if (envValue === "0") return { scope: "lan", forced: true };
  if (typeof rawFileText === "string") {
    try {
      const s = JSON.parse(rawFileText)?.scope;
      if (NETWORK_SCOPES.includes(s)) return { scope: s, forced: false };
    } catch { /* corrupto: se trata como sin elección */ }
  }
  return { scope: "lan", forced: false };
}

/**
 * Alcance cuando el archivo EXISTE: uno ilegible, corrupto o con un valor raro se trata como "local" (falla cerrado:
 * alguien llegó a guardar una elección y no se sabe cuál). `rawFileText === null` = existe pero no se pudo leer.
 * Las variables de entorno siguen mandando.
 */
export function resolveExistingNetworkScope(rawFileText, envValue) {
  const resolved = resolveNetworkScope(rawFileText, envValue);
  if (resolved.forced) return resolved;
  let saved = null;
  if (typeof rawFileText === "string") {
    try { saved = JSON.parse(rawFileText)?.scope; } catch { saved = null; }
  }
  return NETWORK_SCOPES.includes(saved) ? resolved : { scope: "local", forced: false };
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isValidIpv4Loopback(ip) {
  const m = IPV4_RE.exec(ip);
  if (!m) return false;
  if (Number(m[1]) !== 127) return false;
  for (let i = 2; i <= 4; i++) {
    const octet = Number(m[i]);
    if (octet < 0 || octet > 255) return false;
  }
  return true;
}

/**
 * Devuelve true únicamente para direcciones loopback:
 * `127.0.0.0/8`, `::1`, o IPv4-mapped IPv6 `::ffff:127.x.x.x`.
 */
export function isLoopbackAddress(addr) {
  if (typeof addr !== "string" || !addr) return false;
  if (addr === "::1") return true;
  if (isValidIpv4Loopback(addr)) return true;
  if (addr.length > 7 && addr.slice(0, 7).toLowerCase() === "::ffff:") {
    return isValidIpv4Loopback(addr.slice(7));
  }
  return false;
}

/**
 * Lista URLs `http://<ip>:<port>` de las interfaces IPv4 no internas cuando `scope === "lan"`.
 * En `local` devuelve `[]`.
 */
export function networkUrls(ifaces, port, scope) {
  if (scope !== "lan" || !ifaces || typeof ifaces !== "object") return [];
  const seen = new Set();
  const urls = [];
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry && entry.family === "IPv4" && !entry.internal && typeof entry.address === "string" && entry.address) {
        const url = `http://${entry.address}:${port}`;
        if (!seen.has(url)) {
          seen.add(url);
          urls.push(url);
        }
      }
    }
  }
  return urls;
}
