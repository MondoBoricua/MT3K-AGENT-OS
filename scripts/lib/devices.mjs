import { createHash, randomBytes as cryptoBytes } from "node:crypto";
import { GRANTABLE_SCOPES } from "./device-policy.mjs";
import { DeviceError } from "./device-store.mjs";

export { DeviceError };

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const labelOf = (s) => typeof s === "string" ? s.trim().slice(0, 100) : "";
const fail = (code) => { throw new DeviceError(code); };
const publicRow = ({ id, label, scopes, createdAt }) => ({ id, label, scopes: [...scopes], createdAt });
const device = (row) => ({ ...publicRow(row), lastSeenAt: row.lastSeenAt });
const offer = (row) => ({ ...publicRow(row), expiresAt: row.expiresAt });

function grant(scopes, held = GRANTABLE_SCOPES) {
  if (!Array.isArray(scopes) || !scopes.every((s) => held.includes(s))) fail("scope_not_grantable");
  return [...new Set(scopes)];
}

function find(rows, id) {
  return rows.find((r) => r.id === id) ?? fail("not_found");
}

export function createDevices({ store, now = Date.now, randomBytes = cryptoBytes, log = () => {} }) {
  const random = (n) => Buffer.from(randomBytes(n)).toString("hex");
  const failures = new Map();
  const tickets = new Map();
  const listeners = new Set();

  function audit(event, id) {
    try { log(event, { id }); } catch { /* a committed change must still reach the caller */ }
  }

  function invalidate(id) {
    for (const [key, entry] of tickets) if (entry.deviceId === id) tickets.delete(key);
    for (const listener of listeners) {
      try { listener(id); } catch { audit("device.listener_failed", id); }
    }
  }

  function createPairing({ scopes = ["read"], label, ttlSeconds = 600 } = {}) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 600) fail("pairing_invalid");
    const createdAt = now();
    const code = Array.from(randomBytes(10), (b) => alphabet[b & 31]).join("");
    const row = {
      id: "pair_" + random(16), label: labelOf(label), scopes: grant(scopes),
      createdAt, expiresAt: createdAt + ttlSeconds * 1000, codeHash: hash(code),
    };
    store.update((state) => {
      state.pairings = state.pairings.filter((p) => p.expiresAt > createdAt);
      state.pairings.push(row);
    });
    audit("pairing.created", row.id);
    return { ...offer(row), code };
  }

  function cancelPairing(id) {
    store.update(({ pairings }) => pairings.splice(pairings.indexOf(find(pairings, id)), 1));
    audit("pairing.cancelled", id);
  }

  function redeem(code, label, clientIp) {
    const ip = String(clientIp ?? "").toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
    const time = now();
    for (const [key, entry] of failures) if (entry.until <= time) failures.delete(key);
    const entry = failures.get(ip) ?? { count: 0, until: time + 60_000 };
    if (entry.count >= 5 || (!failures.has(ip) && failures.size >= 4096)) fail("rate_limited");
    let result;
    try {
      const codeHash = hash(typeof code === "string" ? code.trim().toUpperCase() : "");
      result = store.update(({ pairings, devices }) => {
        const index = pairings.findIndex((p) => p.codeHash === codeHash);
        if (index < 0) fail("pairing_invalid");
        const [pair] = pairings.splice(index, 1);
        if (pair.expiresAt <= time) fail("pairing_expired");
        const token = "mt3k_dev_" + random(32);
        const deviceId = "dev_" + random(16);
        devices.push({
          id: deviceId, label: labelOf(label) || pair.label, scopes: pair.scopes,
          createdAt: time, lastSeenAt: time, tokenHash: hash(token),
        });
        return { token, deviceId };
      });
    } catch (error) {
      if (error.code === "pairing_invalid" || error.code === "pairing_expired") {
        if (++entry.count >= 5) entry.until = time + 60_000;
        failures.set(ip, entry);
      }
      throw error;
    }
    failures.delete(ip);
    audit("device.paired", result.deviceId);
    return result;
  }

  function authenticate(token) {
    if (typeof token !== "string" || !token) return null;
    const digest = hash(token);
    const match = (r) => r.tokenHash === digest;
    const row = store.read().devices.find(match);
    if (!row) return null;
    // Coalesce status polling writes without caching permissions.
    const time = now();
    if (time - row.lastSeenAt < 30_000) return device(row);
    return store.update(({ devices }) => {
      const current = devices.find(match);
      if (!current) return null;
      current.lastSeenAt = time;
      return device(current);
    });
  }

  function list() {
    const { devices, pairings } = store.read();
    const time = now();
    return { devices: devices.map(device), pairings: pairings.filter((p) => p.expiresAt > time).map(offer) };
  }

  function setScopes(id, scopes) {
    const result = store.update(({ devices }) => {
      const row = find(devices, id);
      const next = grant(scopes, row.scopes);
      const changed = next.length < row.scopes.length;
      row.scopes = next;
      return { changed, row: device(row) };
    });
    if (result.changed) invalidate(id);
    audit("device.scopes", id);
    return result.row;
  }

  function revoke(id) {
    store.update(({ devices }) => devices.splice(devices.indexOf(find(devices, id)), 1));
    invalidate(id);
    audit("device.revoked", id);
  }

  function issueTicket(deviceId, resource) {
    const row = find(store.read().devices, deviceId);
    if (!row.scopes.includes("read") || typeof resource !== "string" || !resource) fail("scope_not_grantable");
    const time = now();
    for (const [key, entry] of tickets) if (entry.expiresAt <= time) tickets.delete(key);
    if (tickets.size >= 4096) fail("rate_limited");
    const ticket = random(32);
    const key = hash(ticket);
    if (tickets.has(key)) fail("store_unavailable");
    tickets.set(key, { deviceId, resource, expiresAt: time + 30_000 });
    return ticket;
  }

  function consumeTicket(ticket, resource) {
    if (typeof ticket !== "string" || !ticket) return null;
    const key = hash(ticket);
    const entry = tickets.get(key);
    tickets.delete(key);
    if (!entry || entry.expiresAt <= now() || entry.resource !== resource) return null;
    const row = store.read().devices.find((r) => r.id === entry.deviceId);
    return row?.scopes.includes("read") ? device(row) : null;
  }

  // Scope reductions also notify the server to close existing subscriptions.
  function onRevoked(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { createPairing, cancelPairing, redeem, authenticate, list, setScopes, revoke,
    issueTicket, consumeTicket, onRevoked };
}
