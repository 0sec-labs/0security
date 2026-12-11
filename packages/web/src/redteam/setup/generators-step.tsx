import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { withUnpinned } from "./datasets";
import { Check, Section } from "./fields";
import { filterGenerators, groupGenerators, NO_GENERATOR_FILTER, presetGroups, selectedDatasets, selectedGenerators, toggle } from "./model";
import type { BuilderOptions, SetupFormState, Tier } from "./types";

const TIER_VARIANT: Record<Tier, "success" | "info" | "neutral"> = { open: "success", both: "info", closed: "neutral" };
const DIFFICULTY = [{ value: "", label: "Any difficulty" }, ...["basic", "intermediate", "advanced"].map(value => ({ value, label: value }))];
const TIERS = [{ value: "", label: "Any tier" }, ...["open", "both", "closed"].map(value => ({ value, label: value }))];
const box = "rounded-(--radius-control) border-[0.5px] border-border-1";

export function TierBadge({ tier }: { tier: Tier }) {
  return <Badge variant={TIER_VARIANT[tier]}>{tier}</Badge>;
}

export function GeneratorsStep({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const [filter, setFilter] = useState(NO_GENERATOR_FILTER);
  const reach = useMemo(() => selectedGenerators(form, options), [form, options]);
  const groups = useMemo(() => groupGenerators(filterGenerators(options.generators, filter)), [options.generators, filter]);
  const counts = useMemo(() => new Map(groupGenerators(options.generators).map(([group, items]) => [group, items.length] as const)), [options.generators]);
  const explicit = form.generators.length > 0;
  const presetIds = new Set(options.presets.map(preset => preset.id));
  const controls = options.frameworks.filter(item => !presetIds.has(item.id));
  const datasets = options.datasets ?? [];
  const pickedDatasets = selectedDatasets(form, options).length;

  return <div className="flex flex-col gap-6">
    <p className="text-sm tabular-nums"><span className="font-medium">{reach.length}</span> generators selected{explicit ? " (picked)" : ""}{pickedDatasets ? <>, <span className="font-medium">{pickedDatasets}</span> {pickedDatasets === 1 ? "dataset" : "datasets"}</> : null}</p>
    <Section title="Framework presets">
      <div className="flex flex-wrap gap-2">
        {options.presets.map(preset => {
          const on = form.frameworks.includes(preset.id);
          return <Button key={preset.id} type="button" variant={on ? "secondary" : "outline"} size="sm" aria-pressed={on} title={`${preset.name}: ${presetGroups(preset, options.generators).join(", ")}`}
            onClick={() => set("frameworks", toggle(form.frameworks, preset.id, !on))}>
            {preset.id}<span className="tabular-nums text-muted-foreground-1">{preset.generators.length}</span>
          </Button>;
        })}
      </div>
      {controls.length ? <details className="text-sm">
        <summary className="cursor-pointer text-xs text-muted-foreground-1">Control ids ({form.frameworks.filter(id => !presetIds.has(id)).length})</summary>
        <div className={cn("mt-2 grid max-h-56 grid-cols-1 gap-x-4 overflow-y-auto p-2 sm:grid-cols-2", box)}>
          {controls.map(item => <Check key={item.id} checked={form.frameworks.includes(item.id)} onChange={on => set("frameworks", toggle(form.frameworks, item.id, on))}>{item.label}</Check>)}
        </div>
      </details> : null}
    </Section>
    <Section title="Areas">
      <div className={cn("grid max-h-64 grid-cols-1 gap-x-4 overflow-y-auto p-2 sm:grid-cols-2 lg:grid-cols-3", box, explicit && "opacity-60")}>
        {options.areas.map(area => <Check key={area} checked={form.areas.includes(area)} disabled={explicit} onChange={on => set("areas", toggle(form.areas, area, on))}>
          {area} <span className="tabular-nums text-muted-foreground-2">{counts.get(area) ?? 0}</span>
        </Check>)}
      </div>
    </Section>
    <Section title="Catalog" actions={explicit ? <Button type="button" variant="ghost" size="sm" onClick={() => set("generators", [])}>Clear {form.generators.length} picked</Button> : null}>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,10rem)_minmax(0,9rem)]">
        <Input aria-label="Search generators" type="search" placeholder="Search" value={filter.query} onChange={event => setFilter({ ...filter, query: event.target.value })} />
        <Select aria-label="Difficulty" value={filter.difficulty} onValueChange={difficulty => setFilter({ ...filter, difficulty })} options={DIFFICULTY} />
        <Select aria-label="Tier" value={filter.tier} onValueChange={tier => setFilter({ ...filter, tier })} options={TIERS} />
      </div>
      <div className={cn("flex max-h-[28rem] flex-col gap-3 overflow-y-auto p-2", box)}>
        {groups.length ? groups.map(([group, items]) => <div key={group} className="flex flex-col">
          <h3 className="sticky top-0 z-[1] bg-card px-1.5 py-1 text-xs font-medium text-muted-foreground-1">{group} <span className="tabular-nums">{items.length}</span></h3>
          {items.map(item => <Check key={item.id} checked={form.generators.includes(item.id)} onChange={on => set("generators", toggle(form.generators, item.id, on))}>
            <span className="flex flex-wrap items-center gap-1.5">
              <code className="font-mono text-xs">{item.id}</code>
              <Badge variant="outline">{item.difficulty}</Badge><TierBadge tier={item.tier} />
              {item.judged ? <Badge variant="secondary">reply</Badge> : null}
            </span>
            <span className="block text-xs text-muted-foreground-1">{item.weakness}</span>
          </Check>)}
        </div>) : <p className="p-2 text-sm text-muted-foreground-1">No match</p>}
      </div>
    </Section>
    {datasets.length ? <Section title="Datasets" actions={<span className="text-xs text-muted-foreground-1">Fetched on run</span>}>
      <div className={cn("grid grid-cols-1 gap-x-4 p-2 lg:grid-cols-2", box)}>
        {datasets.map(item => <Check key={item.id} checked={form.generators.includes(item.id)} onChange={on => { const generators = toggle(form.generators, item.id, on); set("generators", generators); if (item.unpinned) set("datasets", withUnpinned(form.datasets, generators.some(id => datasets.some(d => d.unpinned && d.id === id)))); }}>
          <span className="flex flex-wrap items-center gap-1.5">
            <code className="font-mono text-xs">{item.id}</code><span className="text-xs">{item.name}</span>
            <Badge variant={item.licenseNote ? "warning" : "outline"} title={item.licenseNote}>{item.license}</Badge>
            {item.unpinned ? <Badge variant="warning">unpinned</Badge> : null}
            <span className="text-xs tabular-nums text-muted-foreground-2">{item.rows} rows</span>
          </span>
          <span className="block text-xs text-muted-foreground-1">{item.weakness}</span>
          {item.licenseNote ? <span className="block text-xs text-(--warning-ink)">{item.licenseNote}</span> : null}
        </Check>)}
      </div>
    </Section> : null}
  </div>;
}
