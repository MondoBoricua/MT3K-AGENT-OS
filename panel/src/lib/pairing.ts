// Pairing codes: 10 characters from an alphabet without 0, 1, I or O, shown as XXXXX-XXXXX.
const CODE_RE = /^[A-HJ-NP-Z2-9]{10}$/;

export const normalizePairCode = (raw: string): string => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const looksLikePairCode = (raw: string): boolean => CODE_RE.test(normalizePairCode(raw));
// At the access screen the same field takes the server token, so a code only counts when it is
// typed the way it is shown (two groups of five): a ten-character token is never mistaken for one.
export const looksLikeTypedPairCode = (raw: string): boolean => /^[A-HJ-NP-Z2-9]{5}[\s-]+[A-HJ-NP-Z2-9]{5}$/i.test(raw.trim());
export const formatPairCode = (code: string): string => `${code.slice(0, 5)}-${code.slice(5)}`;

// "#pair=CODE" from a pairing link. The fragment never reaches a server.
export const pairCodeFromHash = (hash: string): string => {
  const raw = /^#pair=([^&]+)/.exec(hash)?.[1] ?? "";
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep the raw text: it will fail the shape check */ }
  return looksLikePairCode(decoded) ? normalizePairCode(decoded) : "";
};

// Read the code once and wipe it from the address bar and this history entry.
export const takePairCode = (): string => {
  const code = pairCodeFromHash(window.location.hash);
  if (window.location.hash.startsWith("#pair=")) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return code;
};

export const pairingLink = (origin: string, code: string): string => `${origin.replace(/\/+$/, "")}/#pair=${code}`;

// A name the owner will recognize in the device list.
export const defaultDeviceLabel = (userAgent: string): string => {
  const device = /iPhone/.test(userAgent) ? "iPhone" : /iPad/.test(userAgent) ? "iPad" : /Android/.test(userAgent) ? "Android"
    : /Macintosh/.test(userAgent) ? "Mac" : /Windows/.test(userAgent) ? "Windows" : /Linux/.test(userAgent) ? "Linux" : "Dispositivo";
  const browser = /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox" : /Chrome\//.test(userAgent) ? "Chrome"
    : /Safari\//.test(userAgent) ? "Safari" : "";
  return browser ? `${device} · ${browser}` : device;
};

// A link a phone can open: never localhost.
export const reachableOrigin = (currentOrigin: string, lanUrls: string[]): string =>
  /\/\/(localhost|127\.|\[::1\])/.test(currentOrigin) && lanUrls.length > 0 ? lanUrls[0] : currentOrigin;
