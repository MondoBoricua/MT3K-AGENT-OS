// Explicit device allowlist from server.mjs. Everything else, including file
// access, uploads, web proxies, broadcast, kill and settings, stays owner-only.
export const GRANTABLE_SCOPES = Object.freeze(["read", "run", "terminal"]);

// GET status and agents must use local results only in the HTTP handler.
// GET pane, pane-explain, pane-stream and wait observe an existing pane.
// POST send, key and prompt-wait drive it. Launch/resume and resize are terminal operations.
const routes = new Map([
  ["GET /api/status", "read"],
  ["GET /api/agents", "read"],
  ["GET /api/pane", "read"],
  ["GET /api/chat", "read"],
  ["GET /api/pane-explain", "read"],
  ["GET /api/pane-stream", "read"],
  ["GET /api/pane-live", "read"],
  ["GET /api/wait", "read"],
  ["POST /api/send", "run"],
  ["POST /api/key", "run"],
  ["POST /api/pane-setting", "run"],
  ["POST /api/pane-live-input", "run"],
  ["POST /api/pane-live-resize", "run"],
  ["POST /api/prompt-wait", "run"],
  ["GET /api/resumable", "terminal"],
  ["POST /api/launch", "terminal"],
  ["POST /api/pane-resize", "terminal"],
  ["GET /api/chats", "read"],
  ["GET /api/chat-events", "read"],
  ["POST /api/chat-prompt", "run"],
  ["POST /api/chat-cancel", "run"],
  ["POST /api/chat-permission", "run"],
  ["POST /api/chat-config", "run"],
  ["POST /api/chat-start", "terminal"],
  ["POST /api/chat-resume", "terminal"],
]);

export function requiredScope(method, pathname, searchParams) {
  if (searchParams?.has("host")) return "owner";
  return routes.get(`${method} ${pathname}`) ?? "owner";
}
