import { Link } from "react-router-dom";
import { sidebarRowClasses } from "./sidebar/sidebar-row";
import { rowNavigation } from "./sidebar/use-row-navigation";
import type { SidebarDensity } from "@/lib/sidebar-rows";
import { useWorkspaceMode } from "./workspace-mode";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

type Kind = "Dataset" | "Prompt" | "Model scan" | "Automation" | "Evaluation" | "Report" | "Finding" | "Profile";
type Visit = { kind: Kind; href: string; title: string };
const Visits = createContext<Visit[]>([]);
const RecordVisit = createContext<(item: Visit) => void>(() => {});
export const useRecentWork = () => useContext(Visits);

// Keep record names in this shell only. No report contents or query strings go to storage.
export function RecentWorkProvider({ children }: { children: ReactNode }) {
  const mode = useWorkspaceMode();
  const [items, setItems] = useState<{ ai: Visit[]; security: Visit[]; appsec: Visit[] }>({ ai: [], security: [], appsec: [] });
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

export function RecentRows({ recent, density }: { recent: Visit[]; density: SidebarDensity }) {
  return recent.map(({ href, title, kind }) => <div key={href} role="listitem" className={sidebarRowClasses(density)}>
    <Link to={href} data-sidebar-row title={title} className="flex min-w-0 flex-1 items-center gap-2 rounded-md focus-visible:outline-ring-inset">
      <span className="truncate">{title}</span>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground-1">{kind}</span>
    </Link>
  </div>);
}

/** The AI workspace lists opened records without mounting conversation history or polling sessions. */
export function RecentAiWork() {
  const recent = useRecentWork();
  if (!recent.length) return null;
  return <section className="px-1.5">
    <h2 className="flex h-8 items-center px-2.5 text-[13px] font-medium">Recent</h2>
    <div role="list" aria-label="Recent AI work" onKeyDown={rowNavigation}>
      <RecentRows recent={recent} density="compact" />
    </div>
  </section>;
}
