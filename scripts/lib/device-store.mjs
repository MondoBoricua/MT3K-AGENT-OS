import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { GRANTABLE_SCOPES } from "./device-policy.mjs";

export class DeviceError extends Error {
  constructor(code) {
    super(code);
    this.name = "DeviceError";
    this.code = code;
  }
}

const empty = () => ({ version: 1, devices: [], pairings: [] });
const timestamp = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const unique = (values) => new Set(values).size === values.length;

function validRows(rows, key, validExtra) {
  return Array.isArray(rows) && rows.every((row) =>
    row && typeof row.id === "string" && row.id.length > 0 &&
    typeof row.label === "string" && timestamp(row.createdAt) &&
    Array.isArray(row.scopes) && unique(row.scopes) &&
    row.scopes.every((s) => GRANTABLE_SCOPES.includes(s)) &&
    digest(row[key]) && validExtra(row)
  ) && unique(rows.map((r) => r.id)) && unique(rows.map((r) => r[key]));
}

function checked(state) {
  if (state?.version !== 1 ||
      !validRows(state.devices, "tokenHash", (r) => timestamp(r.lastSeenAt)) ||
      !validRows(state.pairings, "codeHash", (r) => timestamp(r.expiresAt) &&
        r.expiresAt > r.createdAt && r.expiresAt - r.createdAt <= 600_000)) {
    throw new DeviceError("store_unavailable");
  }
  return state;
}

// A synchronous transaction mutates a private snapshot and returns a result.
// Throwing (or returning a promise) never publishes the snapshot.
function change(state, fn) {
  const result = fn(state);
  if (typeof result?.then === "function") throw new DeviceError("store_unavailable");
  checked(state);
  return result;
}

export function createMemoryStore() {
  let state = empty();
  let writing = false;
  return {
    read: () => structuredClone(state),
    update(fn) {
      if (writing) throw new DeviceError("store_unavailable");
      writing = true;
      try {
        const draft = structuredClone(state);
        const result = change(draft, fn);
        state = structuredClone(draft);
        return result;
      } finally {
        writing = false;
      }
    },
  };
}

function storage(operation) {
  try { return operation(); }
  catch { throw new DeviceError("store_unavailable"); }
}

export function createFileStore(path) {
  const lock = path + ".lock";
  let initialized = false;
  const read = () => storage(() => {
    let raw;
    try { raw = readFileSync(path, "utf8"); }
    catch (error) {
      if (!initialized && error.code === "ENOENT") return empty();
      throw error;
    }
    initialized = true;
    return checked(JSON.parse(raw));
  });

  function persist(state) {
    const temp = path + "." + randomUUID() + ".tmp";
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, path);
      initialized = true;
    } catch (error) {
      try { unlinkSync(temp); } catch { /* preserve original failure */ }
      throw error;
    }
  }

  return {
    read,
    update(fn) {
      // Exclusive across store instances/processes. A stale lock after a crash
      // needs owner inspection. Never steal a potentially active writer's lock.
      storage(() => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        closeSync(openSync(lock, "wx", 0o600));
      });
      try {
        const state = read();
        const result = change(state, fn);
        storage(() => persist(state));
        return result;
      } finally {
        storage(() => unlinkSync(lock));
      }
    },
  };
}
