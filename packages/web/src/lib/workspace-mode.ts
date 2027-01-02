export type WorkspaceMode = "appsec" | "ai" | "security";
export const workspaceHome = { appsec: "/chats?new=1", ai: "/evals", security: "/redteam/security" } as const;

export function isEvaluationSetup(params: URLSearchParams) {
  return params.get("mode") === "eval" && Boolean(params.get("output")?.trim() || params.get("config")?.trim());
}
export const newChatPath = (mode: WorkspaceMode) => mode === "ai" ? "/chats?new=1&mode=ai" : "/chats?new=1";
export const chatKey = (host: string, id: string) => JSON.stringify([host, id]);

/** Existing sessions predate the switcher. Only AI sessions need a local association. */
export function chatMode(ids: readonly string[], host: string, id: string, savedId?: string): WorkspaceMode {
  return ids.includes(chatKey(host, id)) || (savedId && ids.includes(chatKey(host, savedId))) ? "ai" : "appsec";
}

export function routeMode(path: string, search: string, fallback: WorkspaceMode, lookup: (id: string) => WorkspaceMode): WorkspaceMode {
  const params = new URLSearchParams(search);
  if (/^\/redteam\/(models|security|proofs)(\/|$)/.test(path)) return "security";
  if (/^\/redteam\/setup\/?$/.test(path)) return isEvaluationSetup(params) ? "ai" : "security";
  if ((path.startsWith("/evals/runs/") || path.startsWith("/redteam/runs/")) && params.get("workspace") === "security") return "security";
  if (/^\/(evals|redteam|prompts|optimization)(\/|$)/.test(path)) return "ai";
  if (/^\/(findings|supply-chain|cryptography|reports|runs|sentinels|metrics)(\/|$)/.test(path)) return "appsec";

  if (path === "/settings" && params.get("section") === "git") return "appsec";
  if (path === "/chats" && params.get("mode") === "ai") return "ai";
  const session = /^\/chats\/(?:saved\/)?([^/]+)/.exec(path);
  if (session) {
    try { return lookup(decodeURIComponent(session[1]!)); } catch { return "appsec"; }
  }
  return fallback;
}
