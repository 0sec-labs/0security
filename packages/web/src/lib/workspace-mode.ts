export type WorkspaceMode = "appsec" | "ai";
export const newChatPath = (mode: WorkspaceMode) => mode === "ai" ? "/chats?new=1&mode=ai" : "/chats?new=1";
export const chatKey = (host: string, id: string) => JSON.stringify([host, id]);

/** Existing sessions predate the switcher. Only AI sessions need a local association. */
export function chatMode(ids: readonly string[], host: string, id: string, savedId?: string): WorkspaceMode {
  return ids.includes(chatKey(host, id)) || (savedId && ids.includes(chatKey(host, savedId))) ? "ai" : "appsec";
}

export function routeMode(path: string, search: string, fallback: WorkspaceMode, lookup: (id: string) => WorkspaceMode): WorkspaceMode {
  if (/^\/(redteam|prompts)(\/|$)/.test(path)) return "ai";
  if (/^\/(findings|supply-chain|cryptography|reports|runs|sentinels|metrics)(\/|$)/.test(path)) return "appsec";
  const params = new URLSearchParams(search);
  if (path === "/settings" && params.get("section") === "git") return "appsec";
  if (path === "/chats" && params.get("mode") === "ai") return "ai";
  const session = /^\/chats\/(?:saved\/)?([^/]+)/.exec(path);
  if (session) {
    try { return lookup(decodeURIComponent(session[1]!)); } catch { return "appsec"; }
  }
  return fallback;
}
