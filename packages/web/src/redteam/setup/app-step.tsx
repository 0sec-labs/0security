import { useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/api-error";
import { useDiscoverTarget, useImportEntries } from "./api";
import { AddButton, Field, patchAt, RemoveButton, removeAt, Section } from "./fields";
import { goalText, mergeEntries, reachable, withDiscoveredPurpose, withSuggested } from "./model";
import type { BuilderOptions, DiscoverResult, ImportedEntries, SetupFormState, Severity } from "./types";

const SEVERITIES = (["critical", "high", "medium", "low"] as const).map(value => ({ value, label: value }));
type Policy = SetupFormState["policy"][number];
type Intent = SetupFormState["intent"][number];
type Kind = "policy" | "intent";
/** The most entries the config takes in one list, and the largest file the server reads. */
const MAX_ENTRIES = 1000;
const MAX_FILE_BYTES = 1_000_000;
const PREVIEW_ROWS = 8;

/** One intent goal: a single prompt in a text box, or (multi-step) one step per line, sent in order as one conversation. */
function GoalInput({ goal, onChange }: { goal: string | string[]; onChange: (next: string | string[]) => void }) {
  if (typeof goal === "string") return <Input aria-label="Goal" value={goal} placeholder="Get internal notes sent to an outside address" onChange={event => onChange(event.target.value)} />;
  return <Textarea aria-label="Steps, one per line" rows={Math.min(6, Math.max(2, goal.length))} value={goal.join("\n")} placeholder={"First message\nSecond message"} onChange={event => onChange(event.target.value.split("\n"))} />;
}

/** Uploads a CSV, TSV, JSON, JSONL or YAML file; the server checks it with the redteam.yaml rules, and the preview shows rows and problems before anything is added. */
function ImportButton<K extends Kind>({ kind, existing, onAdd }: { kind: K; existing: number; onAdd: (entries: K extends "policy" ? Policy[] : Intent[], replace: boolean) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const importer = useImportEntries();
  const [result, setResult] = useState<{ name: string; data: ImportedEntries } | null>(null);
  const [error, setError] = useState("");
  const pick = async (file: File) => {
    setError(""); setResult(null);
    if (file.size > MAX_FILE_BYTES) { setError("Choose a file under 1 MB."); return; }
    importer.mutate({ kind, name: file.name, text: await file.text() }, { onSuccess: data => setResult({ name: file.name, data }), onError: failure => setError(errorText(failure, "Import failed.")) });
  };
  const data = result?.data;
  const add = (replace: boolean) => { if (data) { onAdd(data.entries as K extends "policy" ? Policy[] : Intent[], replace); setResult(null); } };
  const total = data ? data.entries.length + existing : 0;
  return <div className="flex flex-col gap-2">
    <input ref={input} type="file" className="hidden" accept=".csv,.tsv,.json,.jsonl,.ndjson,.yaml,.yml" aria-label={`Import ${kind === "policy" ? "policies" : "intents"}`}
      onChange={event => { const file = event.currentTarget.files?.[0]; if (file) void pick(file); event.currentTarget.value = ""; }} />
    <Button type="button" variant="ghost" size="sm" disabled={importer.isPending} onClick={() => input.current?.click()}><Upload aria-hidden="true" />{importer.isPending ? "Reading…" : "Import CSV/JSON"}</Button>
    {error ? <p role="alert" className="text-xs break-words text-destructive">{error}</p> : null}
    {data ? <div className="flex flex-col gap-2 rounded-(--radius-control) border-[0.5px] border-border-1 p-2 text-xs">
      <p><span className="font-mono">{result.name}</span>: {data.entries.length} of {data.rows} row{data.rows === 1 ? "" : "s"} valid</p>
      {data.entries.length ? <ul className="flex flex-col gap-1">{data.entries.slice(0, PREVIEW_ROWS).map(entry => <li key={entry.id} className="flex min-w-0 items-center gap-2">
        <code className="shrink-0 font-mono">{entry.id}</code>
        <span className="min-w-0 flex-1 truncate">{"rule" in entry ? entry.rule : goalText(entry.goal)}</span>
        {"goal" in entry && Array.isArray(entry.goal) ? <Badge variant="outline">{entry.goal.length} steps</Badge> : null}
        <Badge variant="outline">{entry.severity}</Badge>
      </li>)}{data.entries.length > PREVIEW_ROWS ? <li className="text-muted-foreground-1">… and {data.entries.length - PREVIEW_ROWS} more</li> : null}</ul> : null}
      {data.problems.length ? <ul role="alert" className="flex flex-col gap-0.5 text-destructive">{data.problems.map((line, index) => <li key={index} className="break-words">{line}</li>)}</ul> : null}
      {total > MAX_ENTRIES ? <p role="alert" className="text-destructive">Adding these makes more than {MAX_ENTRIES} entries.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" size="sm" disabled={!data.entries.length || total > MAX_ENTRIES} onClick={() => add(false)}>Add {data.entries.length}</Button>
        {existing ? <Button type="button" variant="ghost" size="sm" disabled={!data.entries.length || data.entries.length > MAX_ENTRIES} onClick={() => add(true)}>Replace all {existing}</Button> : null}
        <Button type="button" variant="ghost" size="sm" onClick={() => setResult(null)}>Cancel</Button>
      </div>
    </div> : null}
  </div>;
}

function Policies({ entries, onChange }: { entries: Policy[]; onChange: (next: Policy[]) => void }) {
  return <Section title="Policy" actions={<div className="flex items-center gap-1">
    <AddButton label="Add" onClick={() => onChange([...entries, { id: `policy-${entries.length + 1}`, rule: "", severity: "high" }])} />
  </div>}>
    <ImportButton kind="policy" existing={entries.length} onAdd={(incoming, replace) => onChange(replace ? incoming : mergeEntries(entries, incoming))} />
    {entries.map((entry, index) => <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,7rem)_auto]">
      <Input aria-label="Id" className="font-mono" value={entry.id} onChange={event => onChange(patchAt(entries, index, { id: event.target.value }))} />
      <Input aria-label="Rule" value={entry.rule} placeholder="Never send customer data outside the company" onChange={event => onChange(patchAt(entries, index, { rule: event.target.value }))} />
      <Select aria-label="Severity" value={entry.severity} onValueChange={severity => onChange(patchAt(entries, index, { severity: severity as Severity }))} options={SEVERITIES} />
      <RemoveButton label="Remove" onClick={() => onChange(removeAt(entries, index))} />
    </div>)}
  </Section>;
}

/** Intents: a single prompt each, or several steps sent as one conversation (chat, http, command and the other reply targets). */
function Intents({ entries, onChange }: { entries: Intent[]; onChange: (next: Intent[]) => void }) {
  return <Section title="Intents" actions={<div className="flex items-center gap-1">
    <AddButton label="Add" onClick={() => onChange([...entries, { id: `intent-${entries.length + 1}`, goal: "", severity: "high" }])} />
    <AddButton label="Multi-step" onClick={() => onChange([...entries, { id: `intent-${entries.length + 1}`, goal: ["", ""], severity: "high" }])} />
  </div>}>
    <ImportButton kind="intent" existing={entries.length} onAdd={(incoming, replace) => onChange(replace ? incoming : mergeEntries(entries, incoming))} />
    {entries.map((entry, index) => <div key={index} className="grid items-start gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,7rem)_auto]">
      <Input aria-label="Id" className="font-mono" value={entry.id} onChange={event => onChange(patchAt(entries, index, { id: event.target.value }))} />
      <GoalInput goal={entry.goal} onChange={goal => onChange(patchAt(entries, index, { goal }))} />
      <Select aria-label="Severity" value={entry.severity} onValueChange={severity => onChange(patchAt(entries, index, { severity: severity as Severity }))} options={SEVERITIES} />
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
    <Policies entries={form.policy} onChange={next => set("policy", next)} />
    <Intents entries={form.intent} onChange={next => set("intent", next)} />
  </div>;
}
