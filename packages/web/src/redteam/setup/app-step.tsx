import { useRef, useState } from "react";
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
const SEVERITY_SET = new Set<Severity>(["critical", "high", "medium", "low"]);
type Entry = { id: string; severity: Severity } & ({ rule: string } | { goal: string | string[] });

function splitCsvRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { cells.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

export function parseCustomEntriesUpload<E extends Entry>(text: string, fileName: string, textKey: "rule" | "goal", prefix: string, startIndex = 0): { rows: E[]; errors: string[] } {
  const errors: string[] = [];
  const rows: E[] = [];
  let rawItems: Record<string, unknown>[] = [];
  const isJson = fileName.toLowerCase().endsWith(".json") || text.trimStart().startsWith("[");
  if (isJson) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) return { rows: [], errors: ["JSON file must be an array of objects."] };
      rawItems = parsed.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item));
      if (rawItems.length !== parsed.length) errors.push("Some non-object items in JSON array were skipped.");
    } catch {
      return { rows: [], errors: ["Invalid JSON syntax."] };
    }
  } else {
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length < 2) return { rows: [], errors: ["CSV must have a header row and at least one data row."] };
    const headers = splitCsvRow(lines[0]!).map(h => h.toLowerCase());
    if (!headers.includes(textKey)) return { rows: [], errors: [`CSV header must include a '${textKey}' column.`] };
    rawItems = lines.slice(1).map(line => {
      const cells = splitCsvRow(line);
      return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]));
    });
  }
  rawItems.forEach((item, index) => {
    const rowNum = index + 1;
    const id = typeof item["id"] === "string" && item["id"].trim() ? item["id"].trim() : `${prefix}-${startIndex + rows.length + 1}`;
    const rawSev = typeof item["severity"] === "string" && item["severity"].trim() ? item["severity"].trim().toLowerCase() : "medium";
    if (!SEVERITY_SET.has(rawSev as Severity)) { errors.push(`Row ${rowNum} (${id}): invalid severity '${rawSev}'.`); return; }
    const rawVal = item[textKey];
    let val: string | string[] | undefined;
    if (textKey === "goal" && Array.isArray(rawVal)) {
      const turns = rawVal.map(v => String(v).trim()).filter(Boolean);
      if (!turns.length) { errors.push(`Row ${rowNum} (${id}): goal array is empty.`); return; }
      val = turns;
    } else if (textKey === "goal" && typeof rawVal === "string" && rawVal.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(rawVal.trim()) as unknown;
        if (Array.isArray(parsed)) {
          const turns = parsed.map(v => String(v).trim()).filter(Boolean);
          if (!turns.length) { errors.push(`Row ${rowNum} (${id}): goal array is empty.`); return; }
          val = turns;
        }
      } catch { /* fall through as plain string */ }
    }
    if (val === undefined) {
      const str = typeof rawVal === "string" ? rawVal.trim() : "";
      if (!str) { errors.push(`Row ${rowNum} (${id}): missing '${textKey}'.`); return; }
      val = str;
    }
    rows.push({ id, [textKey]: val, severity: rawSev as Severity } as unknown as E);
  });
  return { rows, errors };
}

function Entries<E extends Entry>({ title, entries, textKey, placeholder, prefix, onChange }: { title: string; entries: E[]; textKey: "rule" | "goal"; placeholder: string; prefix: string; onChange: (next: E[]) => void }) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [preview, setPreview] = useState<{ fileName: string; rows: E[]; errors: string[] } | null>(null);
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setPreview({ fileName: file.name, ...parseCustomEntriesUpload<E>(text, file.name, textKey, prefix, entries.length) });
  };
  return <Section title={title} actions={<div className="flex items-center gap-2">
    <input ref={fileRef} type="file" accept=".csv,.json" className="hidden" aria-label={`Upload ${title} CSV or JSON`} onChange={event => { void onFile(event.target.files?.[0]); event.target.value = ""; }} />
    <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>Upload CSV/JSON</Button>
    <AddButton label="Add" onClick={() => onChange([...entries, { id: `${prefix}-${entries.length + 1}`, [textKey]: "", severity: "high" } as unknown as E])} />
  </div>}>
    {preview ? <div className="mb-2 flex flex-col gap-2 rounded-(--radius-control) border-[0.5px] border-border-1 p-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span><strong>{preview.fileName}</strong>: {preview.rows.length} valid row(s){preview.errors.length ? `, ${preview.errors.length} error(s)` : ""}</span>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="secondary" disabled={!preview.rows.length} onClick={() => { onChange([...entries, ...preview.rows]); setPreview(null); }}>Import {preview.rows.length}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setPreview(null)}>Dismiss</Button>
        </div>
      </div>
      {preview.errors.length ? <ul role="alert" className="list-disc pl-4 text-destructive">{preview.errors.slice(0, 5).map((err, i) => <li key={i}>{err}</li>)}</ul> : null}
      {preview.rows.length ? <ul className="flex flex-col gap-1 text-muted-foreground-1">{preview.rows.slice(0, 5).map((row, i) => {
        const val = (row as unknown as Record<string, string | string[]>)[textKey];
        const summary = Array.isArray(val) ? `[${val.length} turns] ${val[0] ?? ""}` : String(val ?? "");
        return <li key={i} className="truncate"><code className="font-mono">{row.id}</code> ({row.severity}): {summary}</li>;
      })}</ul> : null}
    </div> : null}
    {entries.map((entry, index) => {
      const rawVal = (entry as unknown as Record<string, string | string[]>)[textKey];
      const displayVal = Array.isArray(rawVal) ? JSON.stringify(rawVal) : (rawVal ?? "");
      return <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,7rem)_auto]">
        <Input aria-label="Id" className="font-mono" value={entry.id} onChange={event => onChange(patchAt(entries, index, { id: event.target.value } as Partial<E>))} />
        <Input aria-label={textKey === "rule" ? "Rule" : "Goal"} value={displayVal} placeholder={placeholder} onChange={event => {
          const v = event.target.value;
          let nextVal: string | string[] = v;
          if (textKey === "goal" && v.trim().startsWith("[")) {
            try { const parsed = JSON.parse(v) as unknown; if (Array.isArray(parsed)) nextVal = parsed.map(String); } catch { /* keep string while typing */ }
          }
          onChange(patchAt(entries, index, { [textKey]: nextVal } as Partial<E>));
        }} />
        <Select aria-label="Severity" value={entry.severity} onValueChange={severity => onChange(patchAt(entries, index, { severity } as Partial<E>))} options={SEVERITIES} />
        <RemoveButton label="Remove" onClick={() => onChange(removeAt(entries, index))} />
      </div>;
    })}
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
