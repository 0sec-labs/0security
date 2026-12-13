import { usePersistentState } from "@/lib/use-persistent-state";
import { STORAGE_KEYS } from "@/lib/storage";
import type { AgentSort, SidebarDensity } from "@/lib/sidebar-rows";

export const useSidebarDensity = () => usePersistentState<SidebarDensity>(STORAGE_KEYS.sidebarDensity, "comfortable");
export const useAgentSort = () => usePersistentState<AgentSort>(STORAGE_KEYS.sidebarAgentSort, "recent");
