import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CapyCheckIcon as Check, CapyChevronRightIcon as ChevronRight, CapySearchIcon as Search } from "@/ui/icons/capy";
import { Kbd } from "@/ui/components/kbd";
import { cn } from "@/ui/lib/utils";
import { AGENT_ROW_CAP, buildViewMenu, flattenMenuRows, handleMenuKey, type PanelViewCounts, type ViewMenuRow } from "./view-menu-model";
import { shortcutLabel } from "./shortcut-label";
import type { PanelAgentSummary, PanelViewId } from "./types";

const STATUS_DOT: Record<PanelAgentSummary["status"], string> = {
  queued: "bg-muted-foreground-3", running: "bg-success", parked: "bg-warning", completed: "bg-muted-foreground-2", failed: "bg-destructive", stopped: "bg-muted-foreground-3",
};

export type ViewMenuContentProps = {
  onDismiss: () => void;
  counts?: PanelViewCounts;
  agents?: readonly PanelAgentSummary[];
  /** Views that already have a tab; they get a check. */
  openViews?: ReadonlySet<PanelViewId> | readonly PanelViewId[];
  onSelect: (id: PanelViewId, row: ViewMenuRow) => void;
};

const rowClass = "flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left text-sm outline-none select-none hover:bg-muted focus-visible:outline-ring-inset data-[highlighted]:bg-muted";

export function ViewMenuContent({ counts, agents, openViews, onSelect, onDismiss }: ViewMenuContentProps) {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const listId = useId();
  const sections = useMemo(() => buildViewMenu({ counts, agents, query, showAllAgents: showAll }), [counts, agents, query, showAll]);
  const rows = useMemo(() => flattenMenuRows(sections), [sections]);
  const open = useMemo(() => new Set(openViews ?? []), [openViews]);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { setHighlight(query ? 0 : -1); }, [query, showAll]);
  useEffect(() => { list.current?.querySelector("[data-highlighted]")?.scrollIntoView({ block: "nearest" }); }, [highlight]);
  const choose = (row: ViewMenuRow) => {
    if (row.kind === "show-all") { setShowAll(true); search.current?.focus(); return; }
    onSelect(row.id, row);
  };
  let index = -1;
  return <div
    className="mx-auto flex size-full max-w-[1120px] min-w-0 flex-col gap-3 px-4 py-2.5 text-foreground outline-none"
    data-slot="view-menu"
    tabIndex={-1}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      } else if (event.key === "/" && (event.target !== search.current || !query)) {
        event.preventDefault();
        event.stopPropagation();
        search.current?.focus();
      }
    }}
  >
    <label className="flex h-11 shrink-0 items-center gap-2.5 rounded-md border border-border-1 bg-[var(--surface-hover)] px-3 text-muted-foreground-2 focus-within:border-ring">
      <Search aria-hidden="true" className="size-4 shrink-0" />
      <input
        ref={search}
        autoFocus
        value={query}
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          const result = handleMenuKey(event.key, highlight, rows);
          if (!result) return;
          event.preventDefault();
          setHighlight(result.highlight);
          if (result.select) choose(result.select);
        }}
        placeholder={agents?.length ? "Search views and helpers" : "Search views"}
        aria-label="Search views"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={rows[highlight] ? `${listId}-${highlight}` : undefined}
        className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground-2"
      />
      {!query && <Kbd aria-hidden="true" className="h-5 min-w-5">/</Kbd>}
    </label>
    <div ref={list} id={listId} role="listbox" aria-label="Views" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain">
      {sections.length === 0 && <p className="px-2 py-3 text-center text-xs text-muted-foreground-2">No matching views</p>}
      {sections.map(section => <div key={section.label} role="group" aria-label={section.label} className="flex flex-col">
        {section.label !== "Views" && <div className="px-3 pb-1.5 text-xs font-medium text-muted-foreground-2">{section.label}</div>}
        {section.rows.map(row => {
          index += 1;
          const current = index;
          const common = { id: `${listId}-${current}`, role: "option" as const, "aria-selected": row.kind !== "show-all" && open.has(row.id), "data-highlighted": highlight === current ? "" : undefined, onMouseMove: () => setHighlight(current), onClick: () => choose(row) };
          if (row.kind === "show-all") return <button key="show-all" type="button" {...common} className={cn(rowClass, "text-xs text-muted-foreground-1")}>Show all {row.hidden + AGENT_ROW_CAP}</button>;
          if (row.kind === "agent") return <button key={row.id} type="button" {...common} className={rowClass}>
            <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[row.agent.status])} />
            <span className="max-w-1/2 truncate font-medium">{row.agent.name}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground-2">{row.agent.task}</span>
            <ChevronRight aria-hidden="true" className="size-(--icon-xs) shrink-0 text-muted-foreground-3" />
          </button>;
          const Icon = row.view.icon;
          return <button key={row.id} type="button" {...common} className={rowClass}>
            <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground-1" />
            <span className="min-w-0 flex-1 truncate">{row.view.title}</span>
            {open.has(row.id) && <Check aria-label="Open" className="size-4 shrink-0 text-muted-foreground-1" />}
            {row.badge && <span className="shrink-0 text-xs text-muted-foreground-2 tabular-nums">{row.badge}</span>}
            {row.view.shortcut && <span className="shrink-0 text-xs text-muted-foreground-2">{shortcutLabel(row.view.shortcut)}</span>}
          </button>;
        })}
      </div>)}
    </div>
  </div>;
}
