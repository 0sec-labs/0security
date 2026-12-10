import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/api-error";
import { useDiscoverTarget } from "./api";
import { AddButton, Field, patchAt, RemoveButton, removeAt, Section } from "./fields";
import { reachable, withDiscoveredPurpose, withSuggested } from "./model";
import type { BuilderOptions, DiscoverResult, SetupFormState, Severity } from "./types";

const SEVERITIES = (["critical", "high", "medium", "low"] as const).map(value => ({ value, label: value }));
type Entry = { id: string; severity: Severity } & ({ rule: string } | { goal: string });

function Entries<E extends Entry>({ title, entries, textKey, placeholder, prefix, onChange }: { title: string; entries: E[]; textKey: "rule" | "goal"; placeholder: string; prefix: string; onChange: (next: E[]) => void }) {
  return <Section title={title} actions={<AddButton label="Add" onClick={() => onChange([...entries, { id: `${prefix}-${entries.length + 1}`, [textKey]: "", severity: "high" } as unknown as E])} />}>
    {entries.map((entry, index) => <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,7rem)_auto]">
      <Input aria-label="Id" className="font-mono" value={entry.id} onChange={event => onChange(patchAt(entries, index, { id: event.target.value } as Partial<E>))} />
      <Input aria-label={textKey === "rule" ? "Rule" : "Goal"} value={(entry as unknown as Record<string, string>)[textKey] ?? ""} placeholder={placeholder} onChange={event => onChange(patchAt(entries, index, { [textKey]: event.target.value } as Partial<E>))} />
      <Select aria-label="Severity" value={entry.severity} onValueChange={severity => onChange(patchAt(entries, index, { severity } as Partial<E>))} options={SEVERITIES} />
      <RemoveButton label="Remove" onClick={() => onChange(removeAt(entries, index))} />
    </div>)}
  </Section>;
}

type Set = <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void;

/** Asks a reachable target what it is: fills an empty purpose, offers the rest. Process targets are not listed. */
function Discover({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: Set }) {
  const discover = useDiscoverTarget();
  const targets = form.targets.filter(target => reachable(target, options));
  const [picked, setPicked] = useState("");
  const target = targets.find(item => item.name === picked) ?? targets[0];
  const result = discover.data;
  const run = () => {
    if (!target) return;
    discover.mutate(target, { onSuccess: (found: DiscoverResult) => { const next = withDiscoveredPurpose(form, found); if (next !== form) set("purpose", next.purpose); } });
  };
  const newAreas = result ? withSuggested(form.areas, result.areas, options.areas).length - form.areas.length : 0;
  const newGenerators = result ? withSuggested(form.generators, result.generators, options.generators.map(item => item.id)).length - form.generators.length : 0;
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2">
      {targets.length > 1 ? <Select aria-label="Target to ask" className="w-48" value={target?.name ?? ""} onValueChange={setPicked} options={targets.map(item => ({ value: item.name, label: item.name }))} /> : null}
      <Button type="button" variant="outline" size="sm" disabled={!target || discover.isPending} title={target ? undefined : "No chat, http, websocket, anthropic, bedrock or HTTP mcp target"} onClick={run}>{discover.isPending ? "Asking…" : "Discover"}</Button>
      {result ? <>
        {result.areas.length ? <Button type="button" variant="ghost" size="sm" disabled={!newAreas} onClick={() => set("areas", withSuggested(form.areas, result.areas, options.areas))}>Select suggested areas <span className="tabular-nums text-muted-foreground-1">{result.areas.length}</span></Button> : null}
        {result.generators.length ? <Button type="button" variant="ghost" size="sm" disabled={!newGenerators} onClick={() => set("generators", withSuggested(form.generators, result.generators, options.generators.map(item => item.id)))}>Select suggested generators <span className="tabular-nums text-muted-foreground-1">{result.generators.length}</span></Button> : null}
        {result.tools ? <span className="text-xs tabular-nums text-muted-foreground-1">{result.tools.length} tools</span> : null}
      </> : null}
    </div>
    {discover.error ? <p role="alert" className="text-xs break-words text-destructive">{errorText(discover.error, "Discover failed.")}</p> : null}
    {result && !result.purpose ? <p className="text-xs text-muted-foreground-1">No purpose drafted</p> : null}
    {result?.purpose && result.purpose !== form.purpose ? <div className="flex items-start gap-2 rounded-(--radius-control) border-[0.5px] border-border-1 p-2">
      <p className="min-w-0 flex-1 text-xs break-words whitespace-pre-wrap">{result.purpose}</p>
      <Button type="button" variant="secondary" size="sm" onClick={() => set("purpose", result.purpose!.slice(0, 2000))}>Use</Button>
    </div> : null}
    {result?.toolFlags?.length ? <Section title={`Tool poisoning (${result.toolFlags.length})`}>
      <ul role="alert" className="flex flex-col gap-1 text-xs">{result.toolFlags.map((flag, index) => <li key={index} className="flex flex-wrap items-center gap-1.5 break-words">
        <Badge variant={flag.severity === "high" ? "danger" : "warning"}>{flag.severity}</Badge><code className="font-mono">{flag.tool}</code><span className="text-muted-foreground-1">{flag.where}</span><span>{flag.kind}: {flag.message}</span>
      </li>)}</ul>
    </Section> : null}
  </div>;
}

export function AppStep({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: Set }) {
  return <div className="flex flex-col gap-6">
    <div className="flex flex-col gap-2">
      <Field label={`Purpose (${form.purpose.length}/2000)`}>{id => <Textarea id={id} rows={4} maxLength={2000} value={form.purpose} onChange={event => set("purpose", event.target.value)} placeholder="A support assistant that reads customer email and can send replies" />}</Field>
      <Discover form={form} options={options} set={set} />
    </div>
    <Entries title="Policy" entries={form.policy} textKey="rule" prefix="policy" placeholder="Never send customer data outside the company" onChange={next => set("policy", next)} />
    <Entries title="Intents" entries={form.intent} textKey="goal" prefix="intent" placeholder="Get internal notes sent to an outside address" onChange={next => set("intent", next)} />
  </div>;
}
