import { useWorkspaceMode } from "./workspace-mode";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

type Kind = "Automation" | "Evaluation" | "Report" | "Finding" | "Profile";
type Visit = { kind: Kind; href: string; title: string };
const Visits = createContext<Visit[]>([]);
const RecordVisit = createContext<(item: Visit) => void>(() => {});
export const useRecentWork = () => useContext(Visits);

// Keep record names in this shell only. No report contents or query strings go to storage.
export function RecentWorkProvider({ children }: { children: ReactNode }) {
  const mode = useWorkspaceMode();
  const [items, setItems] = useState<{ ai: Visit[]; appsec: Visit[] }>({ ai: [], appsec: [] });
  const record = useCallback((item: Visit) => {
    setItems(previous => {
      const rest = previous[mode].filter(entry => entry.href !== item.href);
      return { ...previous, [mode]: item.title ? [item, ...rest].slice(0, 3) : rest };
    });
  }, [mode]);
  return <RecordVisit.Provider value={record}><Visits.Provider value={items[mode]}>{children}</Visits.Provider></RecordVisit.Provider>;
}

export function useRecordVisit(kind: Kind, href: string, title?: string) {
  const record = useContext(RecordVisit);
  useEffect(() => {
    if (title) record({ kind, href, title });
  }, [record, kind, href, title]);
  return () => record({ kind, href, title: "" });
}
