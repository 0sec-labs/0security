import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useBackendApi } from "@/api";
import { usePersistentState } from "@/lib/use-persistent-state";
import { STORAGE_KEYS } from "@/lib/storage";
import { chatKey, chatMode, workspaceHome, newChatPath, routeMode, type WorkspaceMode } from "@/lib/workspace-mode";

type ModeState = {
  mode: WorkspaceMode;
  switchTo: (next: WorkspaceMode) => void;
  lookup: (host: string, id: string, savedId?: string) => WorkspaceMode;
  mark: (host: string, id: string) => void;
};
const Context = createContext<ModeState>({ mode: "appsec", switchTo: () => {}, lookup: () => "appsec", mark: () => {} });
export const useWorkspaceMode = () => useContext(Context).mode;
export const useSwitchWorkspace = () => useContext(Context).switchTo;
export const useChatWorkspace = () => useContext(Context).lookup;
export const useMarkWorkspaceChat = () => useContext(Context).mark;

export function WorkspaceModeProvider({ children }: { children: ReactNode }) {
  const { client } = useBackendApi();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [preferred, setPreferred] = usePersistentState<WorkspaceMode>(STORAGE_KEYS.workspaceMode, "appsec", { observe: false });
  const [stored, setStored, readIds] = usePersistentState<string[]>(STORAGE_KEYS.aiChats, []);
  const lookup = useCallback((host: string, id: string, savedId?: string) => {
    const ids = readIds();
    return chatMode(Array.isArray(ids) ? ids : [], host, id, savedId);
  }, [readIds, stored]);
  const mode = routeMode(pathname, search, preferred === "ai" || preferred === "security" ? preferred : "appsec", id => lookup(client.backendId, id));
  const mark = useCallback((host: string, id: string) => {
    if (mode !== "ai") return;
    const key = chatKey(host, id);
    setStored(previous => !Array.isArray(previous) ? [key] : previous.includes(key) ? previous : [...previous, key]);
  }, [mode, setStored]);

  // Restore exact deep links only within this mounted workspace. Never store search parameters on disk.
  const last = useRef<Record<WorkspaceMode, string>>({ ...workspaceHome });
  useLayoutEffect(() => {
    if (pathname === "/") return;
    setPreferred(mode);
    if (!/^\/(chats|evals|redteam|optimization|prompts|findings|supply-chain|cryptography|reports|runs|sentinels|metrics)(\/|$)/.test(pathname)) return;
    // Old AI chat links still open, but switching back should return to the last evaluation view.
    if (mode === "ai" && pathname.startsWith("/chats")) return;
    if (pathname === "/chats") last.current[mode] = newChatPath(mode);
    else if (pathname === "/evals/reports" && new URLSearchParams(search).has("preview")) last.current.ai = pathname;
    else last.current[mode] = pathname + search + hash;
  }, [mode, pathname, search, hash, setPreferred]);
  const switchTo = useCallback((next: WorkspaceMode) => {
    if (mode === next) return;
    setPreferred(next);
    navigate(last.current[next]);
  }, [mode, navigate, setPreferred]);
  const value = useMemo(() => ({ mode, switchTo, lookup, mark }), [mode, switchTo, lookup, mark]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
