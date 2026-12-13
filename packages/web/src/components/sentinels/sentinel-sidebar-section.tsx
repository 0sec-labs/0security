import { useState } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { v } from "@/lib/vocabulary";
import { SidebarGroup, SidebarScroll } from "@/ui/components/sidebar";
import { useSentinels } from "@/sentinels/api";
import { orderSentinels } from "@/sentinels/model";
import { agentRow, sortAgents, type AgentSort } from "@/lib/sidebar-rows";
import { SidebarListHeader } from "@/components/sidebar/sidebar-list-header";
import { RowAge, RowSubline, RowTitleLine, sidebarRowClasses } from "@/components/sidebar/sidebar-row";
import { rowNavigation } from "@/components/sidebar/use-row-navigation";
import { useAgentSort, useSidebarDensity } from "@/components/sidebar/use-sidebar-list";
import { openNewAgent } from "@/lib/new-agent";
import { SentinelAvatar } from "./sentinel-avatar";

const SORTS: ReadonlyArray<{ value: AgentSort; label: string }> = [{ value: "recent", label: "Recent" }, { value: "name", label: "Name" }];

/** The Sentinels list: header, then 52px rows (avatar with status badge, title and age, last activity or job line). */
export function SentinelSidebarSection() {
  const { supported, sentinels, isError, refetch } = useSentinels();
  const location = useLocation();
  const [sort, setSort] = useAgentSort();
  const [density, setDensity] = useSidebarDensity();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  if (!supported || (!sentinels.length && !isError)) return null;
  const now = Date.now();
  const filter = query.trim().toLowerCase();
  const items = sortAgents(orderSentinels(sentinels), sort)
    .filter(sentinel => !filter || `${sentinel.name} ${sentinel.mission}`.toLowerCase().includes(filter))
    .map(sentinel => ({ sentinel, row: agentRow(sentinel, now) }));
  const compact = density === "compact";
  return <section className={searching ? "flex max-h-[55%] min-h-32 shrink-0 flex-col" : "flex max-h-[55%] min-h-24 shrink-0 flex-col"}>
    <SidebarListHeader title={v("{Sentinels}")} newLabel={v("New {sentinel}")} onNew={openNewAgent} sortOptions={SORTS} sort={sort} onSort={setSort} density={density} onDensity={setDensity} searchLabel={v("Search {sentinels}")} searchActive={searching} onSearch={() => { setSearching(!searching); setQuery(""); }} />
    {searching && <div className="shrink-0 px-2 pb-1"><input autoFocus aria-label={v("Search {sentinels}")} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") { setSearching(false); setQuery(""); } }} placeholder="Filter by name" className="h-7 w-full rounded-md bg-secondary px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground-1 focus-visible:outline-ring-inset" /></div>}
    <SidebarScroll id="navigation-agents" className="flex-auto" onKeyDown={rowNavigation}>
    <SidebarGroup aria-label={v("{Sentinels}")} className="gap-0 px-0.5 py-0">
      {items.length === 0 && (isError ?
        <button type="button" onClick={() => void refetch()} className="px-2 py-2 text-left text-xs text-muted-foreground hover:text-foreground">Couldn’t load agents. Retry</button> :
        <p className="px-2 py-2 text-xs text-muted-foreground">No matches</p>)}
      {items.map(({ sentinel, row }) => {
        const active = location.pathname.endsWith(`/sentinels/${encodeURIComponent(row.id)}`);
        return <NavLink key={row.id} to={row.href} data-sidebar-row data-active={active || undefined} aria-label={`${row.name}, ${row.badgeLabel}`} className={sidebarRowClasses(density)}>
          <SentinelAvatar sentinel={sentinel} badge={row.badge} size={compact ? "xs" : "md"} />
          <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <RowTitleLine title={row.name} trailing={row.needsYou ? <RowAge className="text-primary-ink">needs you</RowAge> : <RowAge>{row.age}</RowAge>} />
            {!compact && <RowSubline className={row.subtitle.tone === "accent" ? "text-primary-ink" : undefined}>{row.subtitle.text}</RowSubline>}
          </span>
        </NavLink>;
      })}
    </SidebarGroup>
    </SidebarScroll>
  </section>;
}
