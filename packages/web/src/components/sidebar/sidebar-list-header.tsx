import { Ellipsis, Plus, Search } from "lucide-react";
import type { SidebarDensity } from "@/lib/sidebar-rows";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
export function SidebarListHeader<Sort extends string>({ title, newLabel, onNew, searchLabel, onSearch, searchActive, sortOptions, sort, onSort, density, onDensity }: {
  title: string;
  newLabel: string;
  onNew: () => void;
  sortOptions: ReadonlyArray<{ value: Sort; label: string }>;
  sort: Sort;
  onSort: (sort: Sort) => void;
  density: SidebarDensity;
  onDensity: (density: SidebarDensity) => void;
  searchLabel: string;
  onSearch: (trigger: HTMLElement) => void;
  searchActive?: boolean;
}) {
  return <div className="mt-0.5 mb-1 flex h-8 shrink-0 items-center gap-0.5 pr-2 pl-4">
    <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{title}</h2>
    <Tooltip content={searchLabel} side="bottom"><Button type="button" variant="ghost" size="icon-sm" aria-label={searchLabel} aria-pressed={searchActive} className="text-muted-foreground-1 aria-pressed:bg-foreground/8 aria-pressed:text-foreground" onClick={event => onSearch(event.currentTarget)}><Search /></Button></Tooltip>
    <Tooltip content={newLabel} side="bottom"><Button type="button" variant="ghost" size="icon-sm" aria-label={newLabel} className="text-muted-foreground-1" onClick={onNew}><Plus /></Button></Tooltip>
    <DropdownMenu>
      <Tooltip content={`${title} options`} side="bottom">
        <DropdownMenu.Trigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label={`${title} options`} className="text-muted-foreground-1" />}><Ellipsis /></DropdownMenu.Trigger>
      </Tooltip>
      <DropdownMenu.Content align="end" sideOffset={4} className="w-48">
        <DropdownMenu.Group>
          <DropdownMenu.Label>Sort by</DropdownMenu.Label>
          {sortOptions.map(option => <DropdownMenu.Item key={option.value} selected={sort === option.value} onClick={() => onSort(option.value)}>{option.label}</DropdownMenu.Item>)}
        </DropdownMenu.Group>
        <DropdownMenu.Group>
          <DropdownMenu.Label>Density</DropdownMenu.Label>
          <DropdownMenu.Item selected={density === "comfortable"} onClick={() => onDensity("comfortable")}>Comfortable</DropdownMenu.Item>
          <DropdownMenu.Item selected={density === "compact"} onClick={() => onDensity("compact")}>Compact</DropdownMenu.Item>
        </DropdownMenu.Group>
      </DropdownMenu.Content>
    </DropdownMenu>
  </div>;
}
