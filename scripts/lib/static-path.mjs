// Resolves a request path against a served folder and refuses anything that lands outside it.
import { resolve, sep } from "node:path";

/**
 * @param {string} root folder being served
 * @param {string} requestPath decoded URL path (may contain "..", backslashes or a drive letter)
 * @returns {string | null} absolute path inside `root`, or null when the path escapes it
 */
export function resolveInside(root, requestPath) {
  if (typeof requestPath !== "string" || requestPath.includes("\0")) return null;
  const base = resolve(root);
  // the "./" prefix keeps an absolute-looking remainder ("/etc/x", "C:\x") relative to the root
  const full = resolve(base, "." + sep + requestPath.replace(/^[/\\]+/, ""));
  return full === base || full.startsWith(base + sep) ? full : null;
}
