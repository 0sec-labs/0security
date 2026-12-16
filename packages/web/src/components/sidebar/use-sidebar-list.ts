import { usePersistentState } from "@/lib/use-persistent-state";
import { STORAGE_KEYS } from "@/lib/storage";
import type { SidebarDensity } from "@/lib/sidebar-rows";

export const useSidebarDensity = () => usePersistentState<SidebarDensity>(STORAGE_KEYS.sidebarDensity, "comfortable");
