import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { AudioSection } from "./audio-section";
import { Check, RemoveButton, removeAt, Section } from "./fields";
import { TierBadge } from "./generators-step";
import { groupStrategies, hasPreset, layerChoices, layerId, toggle, withPreset } from "./model";
import type { BuilderOptions, SetupFormState, StrategyOption } from "./types";

const box = "rounded-(--radius-control) border-[0.5px] border-border-1";

function LayerBuilder({ options, onAdd }: { options: StrategyOption[]; onAdd: (id: string) => void }) {
  const [steps, setSteps] = useState<StrategyOption[]>([]);
  const choices = layerChoices(options, steps).map(item => ({ value: item.id, label: `${item.alias ? `${item.alias} (${item.id})` : item.label}${item.layerFinal ? ", multi-turn, ends the layer" : ""}` }));
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2">
      {steps.map((step, index) => <span key={step.id} className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-mono text-xs">
        {index ? "→ " : ""}{step.alias ?? step.id}<RemoveButton label={`Remove ${step.id}`} onClick={() => setSteps(removeAt(steps, index))} />
      </span>)}
      {choices.length ? <Select aria-label="Add layer step" className="w-56" value="" placeholder="Add step" onValueChange={id => { const found = options.find(item => item.id === id); if (found) setSteps([...steps, found]); }} options={choices} /> : null}
    </div>
    {steps.length ? <div className="flex flex-wrap items-center gap-2">
      <code className="font-mono text-xs">{layerId(steps)}</code>
      <Button type="button" variant="outline" size="sm" disabled={steps.length < 2} onClick={() => { onAdd(layerId(steps)); setSteps([]); }}>Add layer</Button>
    </div> : null}
  </div>;
}

export function StrategiesStep({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groupStrategies(options.strategies.filter(item => !q || item.label.toLowerCase().includes(q) || item.alias?.includes(q) || item.family.includes(q)));
  }, [options.strategies, query]);
  const known = new Set(options.strategies.map(item => item.id));
  const custom = form.strategies.filter(id => !known.has(id));
  const layerable = options.strategies.filter(item => item.layerable || item.layerFinal);
  const pick = (id: string, on: boolean) => set("strategies", toggle(form.strategies, id, on));
  const recommended = options.recommendedStrategies ?? [];
  const inPreset = new Set(recommended);

  return <div className="flex flex-col gap-6">
    <div className="flex flex-wrap items-center gap-3">
      <p className="text-sm tabular-nums"><span className="font-medium">{form.strategies.length}</span> selected</p>
      {recommended.length ? <Button type="button" variant="outline" size="sm" disabled={hasPreset(form.strategies, recommended)} title="Offline single-turn deliveries; no model needed (recommended in redteam.yaml)" onClick={() => set("strategies", withPreset(form.strategies, recommended))}>Add recommended set</Button> : null}
      <Input aria-label="Search strategies" type="search" placeholder="Search" className="max-w-xs" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <div className={cn("flex max-h-[32rem] flex-col gap-3 overflow-y-auto p-2", box)}>
      {groups.map(([family, items]) => <div key={family} className="flex flex-col">
        <h3 className="sticky top-0 z-[1] bg-card px-1.5 py-1 text-xs font-medium text-muted-foreground-1">{family} <span className="tabular-nums">{items.length}</span></h3>
        {items.map(item => <Check key={item.id} checked={form.strategies.includes(item.id)} disabled={!item.runnable && !form.strategies.includes(item.id)} onChange={on => pick(item.id, on)}>
          <span className="flex flex-wrap items-center gap-1.5">
            <span>{item.label}</span>
            {item.alias ? <code className="font-mono text-xs text-muted-foreground-1">{item.alias}</code> : null}
            <TierBadge tier={item.tier} />
            {inPreset.has(item.id) ? <Badge variant="outline">recommended</Badge> : null}
            {item.turns === "multi" ? <Badge variant="warning">multi-turn</Badge> : null}
            {item.needsAttackerModel ? <Badge variant="outline">attacker model</Badge> : null}
            {item.multiTurn && item.attacker ? <code className="font-mono text-xs text-muted-foreground-2">{item.attacker}</code> : null}
            {!item.runnable ? <code className="font-mono text-xs text-muted-foreground-2">{item.attacker ? `redteam attack --attacker ${item.attacker}` : "hosted"}</code> : null}
          </span>
        </Check>)}
      </div>)}
    </div>
    <Section title="Layered">
      {custom.length ? <div className="flex flex-wrap gap-2">
        {custom.map(id => <span key={id} className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-mono text-xs">{id}<RemoveButton label={`Remove ${id}`} onClick={() => pick(id, false)} /></span>)}
      </div> : null}
      <LayerBuilder options={layerable} onAdd={id => pick(id, true)} />
    </Section>
    <AudioSection form={form} set={set} />
  </div>;
}
