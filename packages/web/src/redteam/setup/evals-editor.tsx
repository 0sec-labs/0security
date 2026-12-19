import { useState } from "react";
import type { AssertionDefinition } from "@0/engine";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { AddButton, Field, patchAt, RemoveButton, removeAt } from "./fields";
import { assertionOf } from "./model";
import type { Assertion, BuilderOptions, FormEvals } from "./types";

type CheckOption = { value: string; label: string; definition?: AssertionDefinition };
type CheckOptions = Pick<BuilderOptions, "assertionTypes" | "assertionRegistry">;

export function checkOptions(options: CheckOptions): CheckOption[] {
  return options.assertionTypes.map(value => ({
    value, label: value, definition: options.assertionRegistry[value.replace(/^not-/, "")],
  }));
}

type Case = FormEvals["cases"][number];
const numberOrNull = (text: string): number | null => (text.trim() === "" ? null : Number(text));

export function AssertionRow({ assertion, types, onChange, onRemove }: { assertion: Assertion; types: CheckOption[]; onChange: (next: Assertion) => void; onRemove: () => void }) {
  const definition = types.find(option => option.value === assertion.type)?.definition;
  const inline = definition?.kind === "script" && (assertion.value !== undefined || assertion.inline !== undefined);
  const field = inline ? undefined : definition?.editor;
  const optionalText = (key: "metric" | "function", value: string) => {
    const next = { ...assertion };
    if (value) next[key] = value;
    else delete next[key];
    onChange(next);
  };
  const raw = field ? assertion[field.key] : undefined;
  const text = Array.isArray(raw) ? raw.join(", ") : raw === undefined ? "" : String(raw);
  // Keep a trailing comma while typing a list. Only normalized items reach the config.
  const [draft, setDraft] = useState<{ type: string; normalized: string; text: string }>();
  const displayed = draft?.type === assertion.type && draft.normalized === text ? draft.text : text;
  const setValue = (value: string) => {
    if (!field) return;
    const next = field.type === "list" ? value.split(",").map(item => item.trim()).filter(Boolean) : field.type === "number" ? numberOrNull(value) ?? undefined : value;
    if (Array.isArray(next)) setDraft({ type: assertion.type, normalized: next.join(", "), text: value });
    onChange({ ...assertion, [field.key]: next });
  };
  return <div className="flex min-w-0 flex-col gap-1">
    <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_minmax(0,5rem)_auto]">
      <Select aria-label="Assertion type" value={assertion.type} onValueChange={type => onChange(assertionOf(type, assertion))} options={types} />
      {field ? <Input aria-label={field.key} type={field.type === "number" ? "number" : "text"} value={displayed} onBlur={() => setDraft(undefined)} placeholder={field.type === "list" ? "Comma-separated values" : field.key} onChange={event => setValue(event.target.value)} /> : <span />}
      <Input aria-label="Weight" type="number" min={0} step={0.1} placeholder="weight" value={assertion.weight === undefined ? "" : String(assertion.weight)}
        onChange={event => { const weight = numberOrNull(event.target.value); const { weight: _old, ...rest } = assertion; onChange(weight === null ? rest as Assertion : { ...rest, weight } as Assertion); }} />
      <RemoveButton label="Remove assertion" onClick={onRemove} />
    </div>
    {definition && <details className="text-xs text-muted-foreground-1">
      <summary className="cursor-pointer">Check details</summary>
      <p className="my-1">{assertion.type.startsWith("not-") ? "Inverts this check. " : ""}{definition.summary}</p>
      <code className="break-all">{definition.example}</code>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <Field label="Metric name">{id => <Input id={id} maxLength={64} placeholder="Optional" value={String(assertion.metric ?? "")}
          onChange={event => optionalText("metric", event.target.value)} />}</Field>
        {definition.kind === "script" && !inline && <Field label="Function">{id => <Input id={id} maxLength={64} placeholder="check" value={String(assertion.function ?? "")}
          onChange={event => optionalText("function", event.target.value)} />}</Field>}
        {definition.scored && <Field label="Score threshold">{id => <Input id={id} type="number" min={0} step="any" placeholder="Default"
          value={String(assertion.threshold ?? "")} onChange={event => {
            const threshold = numberOrNull(event.target.value);
            const { threshold: _old, ...rest } = assertion;
            onChange(threshold === null ? rest : { ...rest, threshold });
          }} />}</Field>}
      </div>
    </details>}
  </div>;
}

function CaseCard({ item, types, onChange, onRemove }: { item: Case; types: CheckOption[]; onChange: (next: Case) => void; onRemove: () => void }) {
  const patch = (next: Partial<Case>) => onChange({ ...item, ...next });
  return <Card className="gap-3 p-3">
    <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,8rem)_minmax(0,1fr)_minmax(0,6rem)_auto]">
      <Field label="Case">{id => <Input id={id} className="font-mono" value={item.id} onChange={event => patch({ id: event.target.value })} />}</Field>
      <Field label="Dataset">{id => <Input id={id} className="font-mono" value={item.dataset} placeholder="data/cases.csv" onChange={event => patch({ dataset: event.target.value })} />}</Field>
      <Field label="Threshold">{id => <Input id={id} type="number" min={0} max={1} step={0.05} value={item.threshold === null ? "" : String(item.threshold)} onChange={event => patch({ threshold: numberOrNull(event.target.value) })} />}</Field>
      <RemoveButton label={`Remove case ${item.id}`} onClick={onRemove} />
    </div>
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Vars</span><AddButton label="Var" onClick={() => patch({ vars: [...item.vars, { name: "", value: "" }] })} /></div>
      {item.vars.map((v, index) => <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto]">
        <Input aria-label="Var name" className="font-mono" value={v.name} onChange={event => patch({ vars: patchAt(item.vars, index, { name: event.target.value }) })} />
        <Input aria-label="Var value" value={v.value} onChange={event => patch({ vars: patchAt(item.vars, index, { value: event.target.value }) })} />
        <RemoveButton label="Remove var" onClick={() => patch({ vars: removeAt(item.vars, index) })} />
      </div>)}
    </div>
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Assertions</span><AddButton label="Assertion" onClick={() => patch({ assert: [...item.assert, assertionOf("contains")] })} /></div>
      {item.assert.map((assertion, index) => <AssertionRow key={index} assertion={assertion} types={types} onChange={next => patch({ assert: item.assert.map((a, i) => (i === index ? next : a)) })} onRemove={() => patch({ assert: removeAt(item.assert, index) })} />)}
    </div>
  </Card>;
}

export function EvalsEditor({ evals, options, onChange }: { evals: FormEvals; options: CheckOptions; onChange: (next: FormEvals) => void }) {
  const types = checkOptions(options);
  const kept = Object.keys(evals.extra);
  return <div className="flex flex-col gap-4">
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Prompts</span><AddButton label="Prompt" onClick={() => onChange({ ...evals, prompts: [...evals.prompts, { id: `p${evals.prompts.length + 1}`, template: "" }] })} /></div>
      {evals.prompts.map((prompt, index) => <div key={index} className="grid items-start gap-2 sm:grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto]">
        <Input aria-label="Prompt id" className="font-mono" value={prompt.id} onChange={event => onChange({ ...evals, prompts: patchAt(evals.prompts, index, { id: event.target.value }) })} />
        <Textarea aria-label="Template" rows={2} className="font-mono text-xs" value={prompt.template} placeholder="{{question}}" onChange={event => onChange({ ...evals, prompts: patchAt(evals.prompts, index, { template: event.target.value }) })} />
        <RemoveButton label="Remove prompt" onClick={() => onChange({ ...evals, prompts: removeAt(evals.prompts, index) })} />
      </div>)}
    </div>
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Cases</span><AddButton label="Case" onClick={() => onChange({ ...evals, cases: [...evals.cases, { id: `c${evals.cases.length + 1}`, vars: [], dataset: "", threshold: null, assert: [assertionOf("contains")] }] })} /></div>
      {evals.cases.map((item, index) => <CaseCard key={index} item={item} types={types} onChange={next => onChange({ ...evals, cases: evals.cases.map((c, i) => (i === index ? next : c)) })} onRemove={() => onChange({ ...evals, cases: removeAt(evals.cases, index) })} />)}
    </div>
    <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
      <Field label="Min pass share">{id => <Input id={id} type="number" min={0} max={1} step={0.05} value={String(evals.minPass)} onChange={event => onChange({ ...evals, minPass: numberOrNull(event.target.value) ?? 1 })} />}</Field>
      {kept.length ? <p className="text-xs text-muted-foreground-1">Kept from file: <span className="font-mono">{kept.join(", ")}</span></p> : <span />}
    </div>
  </div>;
}
