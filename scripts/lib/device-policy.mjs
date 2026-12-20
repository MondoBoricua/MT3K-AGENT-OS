// Explicit device allowlist from server.mjs. Everything else, including file
// access, uploads, web proxies, broadcast, kill and settings, stays owner-only.
// "detail" unlocks no route: it only adds the redacted tool arguments (commands, paths, queries) to GET /api/chat.
export const GRANTABLE_SCOPES = Object.freeze(["read", "run", "terminal", "detail"]);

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

// The redacted tool detail of a chat goes to whoever may manage devices, and to a paired device
// the owner granted the "detail" scope to. An open or trusted network client never gets it.
export function canSeeChatDetail(ctx) {
  if (!ctx) return false;
  if (ctx.kind === "owner") return true;
  if (ctx.kind !== "device") return ctx.local === true;
  const scopes = ctx.device?.scopes;
  return Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string") && scopes.includes("detail");
}

export function requiredScope(method, pathname, searchParams) {
  if (searchParams?.has("host")) return "owner";
  return routes.get(`${method} ${pathname}`) ?? "owner";
}
