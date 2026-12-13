import { useSyncExternalStore } from "react";

export const PR_REVIEW_PRESET = "pr-security-reviewer";

/** One dialog for the whole app. null closes it, "" starts blank. */
let initialPreset: string | null = null;
const listeners = new Set<() => void>();
function set(next: string | null) {
  if (initialPreset === next) return;
  initialPreset = next;
  listeners.forEach(listener => listener());
}

export const openNewAgent = (): void => set("");
export const openPrReviewSetup = (): void => set(PR_REVIEW_PRESET);
export const isNewAgentOpen = (): boolean => initialPreset !== null;
export const setNewAgentOpen = (open: boolean): void => set(open ? initialPreset ?? "" : null);
export const newAgentPreset = (): string | null => initialPreset;
export function useNewAgentPreset(): string | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, newAgentPreset, () => null);
}
