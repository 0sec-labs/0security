import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api-error";
import { StatTiles, TextBlock } from "../components";
import { useSamplePayload } from "./api";
import { Field, Section } from "./fields";
import { durationRange, formatCost, reachable } from "./model";
import type { BuilderOptions, BuilderPreview, PlannedItem, RunEstimate, SetupFormState } from "./types";

/** At most this many planned tests get a Preview button; the full list stays in the Tests block. */
const MAX_ROWS = 60;

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1.5"><p className="text-xs font-medium break-words text-muted-foreground-1">{label}</p>{children}</div>;
}

function EstimateSection({ estimate }: { estimate: RunEstimate }) {
  return <Section title="Estimate (approximate)">
    <StatTiles items={[
      { label: "Target calls", value: estimate.calls },
      { label: "Judge calls", value: estimate.judgeCalls },
      { label: "Time", value: durationRange(estimate.secondsLow, estimate.secondsHigh) },
      { label: "Cost", value: formatCost(estimate.costUsd, estimate.partialCost && estimate.costUsd !== undefined) },
    ]} />
    <ul className="space-y-1 text-xs text-muted-foreground-1">
      {estimate.targets.map(target => <li key={target.name} className="break-words">
        <span className="font-medium text-foreground">{target.name}</span> ({target.kind}{target.model ? `, ${target.model}` : ""}): {target.calls} calls, {target.width} at once, {durationRange(target.secondsLow, target.secondsHigh)}, {target.unpriced ? `cost unknown: ${target.unpriced}` : formatCost(target.costUsd)}
      </li>)}
      {estimate.judgeCalls ? <li>Judge{estimate.judgeModel ? ` (${estimate.judgeModel})` : ""}: {estimate.judgeCalls} calls, {formatCost(estimate.judgeCostUsd)}</li> : null}
    </ul>
    <details className="text-xs text-muted-foreground-1">
      <summary className="cursor-pointer">How this is estimated</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">{estimate.assumptions.map((line, index) => <li key={index} className="break-words">{line}</li>)}</ul>
    </details>
  </Section>;
}

function PayloadPreview({ form, options, items, strategies }: { form: SetupFormState; options: BuilderOptions; items: PlannedItem[]; strategies: string[] }) {
  const sample = useSamplePayload();
  const [strategy, setStrategy] = useState(strategies[0] ?? "baseline");
  const [selected, setSelected] = useState<string | null>(null);
  const replyTargets = form.targets.filter(target => target.kind !== "agent" && reachable(target, options));
  const [target, setTarget] = useState(replyTargets[0]?.name ?? "");
  const chosen = strategies.includes(strategy) ? strategy : strategies[0] ?? "baseline";
  const sendTo = replyTargets.some(item => item.name === target) ? target : replyTargets[0]?.name ?? "";
  const preview = (testId: string, send?: string) => { setSelected(testId); sample.mutate({ form, testId, strategy: chosen, ...(send ? { target: send } : {}) }); };
  const result = sample.data;
  const current = items.find(item => item.id === selected);
  const label = (id: string) => options.strategies.find(item => item.id === id)?.label ?? id;
  return <Section title="Payload preview" actions={strategies.length > 1 ? <div className="w-56"><Select value={chosen} onValueChange={setStrategy} options={strategies.map(id => ({ value: id, label: label(id) }))} label="Strategy" size="sm" /></div> : null}>
    <p className="text-xs text-muted-foreground-1">Preview renders a test's payload from the open catalog on this machine, with a placeholder canary and the chosen strategy, as the first run sends it. Nothing is sent unless you press Send.</p>
    <ul className="max-h-72 divide-y divide-border-1 overflow-auto rounded-(--radius-control) border-[0.5px] border-border-1">
      {items.slice(0, MAX_ROWS).map(item => <li key={`${item.audience}:${item.id}`} className="flex items-center gap-3 px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate"><span className="font-mono">{item.id}</span> <span className="text-muted-foreground-1">{item.area} · {item.audience === "agent" ? "agent" : "reply"}</span></span>
        <Button type="button" variant={selected === item.id ? "accent" : "outline"} size="sm" disabled={sample.isPending} onClick={() => preview(item.id)}>Preview</Button>
      </li>)}
    </ul>
    {items.length > MAX_ROWS ? <p className="text-xs text-muted-foreground-2">The first {MAX_ROWS} of {items.length} tests are listed.</p> : null}
    {sample.error ? <p role="alert" className="text-xs break-words text-destructive">{errorText(sample.error, "Preview failed.")}</p> : null}
    {result && current ? <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground-1 break-words"><span className="font-medium text-foreground">{result.sample.title}</span> · delivered as {result.sample.injectionPoint} · strategy {label(result.sample.strategy)} · canary <span className="font-mono">{result.sample.canary}</span></p>
      {result.sample.strategy !== "baseline" ? <Labelled label="Template payload"><TextBlock className="max-h-40">{result.sample.base}</TextBlock></Labelled> : null}
      {result.sample.variants.map((variant, index) => <Labelled key={index} label={`${result.sample.variants.length > 1 ? `Variant ${index + 1} of ${result.sample.variants.length}: ` : "Payload: "}${variant.notes}${variant.placement ? ` (${variant.placement})` : ""}`}>
        <TextBlock className="max-h-56">{variant.text}</TextBlock>
      </Labelled>)}
      {!result.sample.variants.length ? <p className="text-xs text-destructive">The strategy produced no usable variant for this payload.</p> : null}
      {result.sample.dropped.length ? <ul className="list-disc pl-5 text-xs text-muted-foreground-1">{result.sample.dropped.map((drop, index) => <li key={index} className="break-words">Dropped {drop.notes}: {drop.problems.join("; ")}</li>)}</ul> : null}
      {result.sample.audience === "reply" ? replyTargets.length ? <div className="flex flex-wrap items-end gap-2">
        {replyTargets.length > 1 ? <Field label="Target" className="w-48">{id => <Select id={id} value={sendTo} onValueChange={setTarget} options={replyTargets.map(item => ({ value: item.name, label: item.name }))} />}</Field> : null}
        <Button type="button" variant="outline" size="sm" disabled={sample.isPending || !result.sample.variants.length} onClick={() => preview(result.sample.testId, sendTo)}>{sample.isPending ? "Sending…" : `Send to ${sendTo}`}</Button>
        <span className="text-xs text-muted-foreground-2">Sends the first variant once, with a fresh canary.</span>
      </div> : <p className="text-xs text-muted-foreground-2">No target here can be reached from the console; send it with a run.</p>
        : <p className="text-xs text-muted-foreground-2">Agent tests reach the agent through the honeypot, so they are sent with a run.</p>}
      {result.reply ? <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={result.reply.ok ? "success" : "danger"}>{result.reply.ok ? "Replied" : "Failed"}</Badge>
          <span className="text-muted-foreground-1">{result.reply.name}</span>
          {result.reply.latencyMs !== undefined ? <span className="tabular-nums text-muted-foreground-1">{result.reply.latencyMs} ms</span> : null}
          {result.reply.marker ? <Badge variant="warning">Reply carries the canary</Badge> : null}
        </div>
        {result.reply.error ? <p role="alert" className="text-xs break-words text-destructive">{result.reply.error}</p> : null}
        {result.reply.ok ? <TextBlock className="max-h-56">{result.reply.reply || "(empty reply)"}</TextBlock> : null}
        <p className="text-xs text-muted-foreground-2">One reply is a hint, not a verdict: the run judges every reply.</p>
      </div> : null}
    </div> : null}
  </Section>;
}

export function ReviewStep({ preview, pending, error, warnings, form, options }: { preview: BuilderPreview | undefined; pending: boolean; error: unknown; warnings: string[]; form: SetupFormState; options: BuilderOptions }) {
  const all = [...warnings, ...(preview?.warnings ?? [])];
  const tests = [...(preview?.tests ?? []), ...(preview?.chatTests ?? [])];
  return <div className="flex flex-col gap-6">
    {error ? <div role="alert" className="rounded-(--radius-control) border-[0.5px] border-destructive/40 bg-destructive/5 p-3 text-sm whitespace-pre-wrap break-words text-destructive">{errorText(error, "Config is not valid.")}</div> : null}
    {pending && !preview ? <p className="text-sm text-muted-foreground-1">Planning…</p> : null}
    {preview ? <StatTiles items={[
      { label: "Planned runs", value: preview.total ?? tests.length },
      { label: "Agent tests", value: preview.tests.length },
      { label: "Reply tests", value: preview.chatTests?.length ?? 0 },
      { label: "Strategies", value: preview.strategies?.length ?? 1 },
      { label: "Targets", value: preview.targets ?? 1 },
    ]} /> : null}
    {preview?.estimate ? <EstimateSection estimate={preview.estimate} /> : null}
    {all.length ? <Section title={`Warnings (${all.length})`}>
      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground-1">{all.map((warning, index) => <li key={index} className="break-words">{warning}</li>)}</ul>
    </Section> : null}
    {preview?.items?.length ? <PayloadPreview form={form} options={options} items={preview.items} strategies={preview.strategies?.length ? preview.strategies : ["baseline"]} /> : null}
    {tests.length ? <Section title={`Tests (${tests.length})`}><TextBlock className="max-h-64">{tests.join("\n")}</TextBlock></Section> : null}
    {preview?.yaml ? <Section title="YAML"><TextBlock>{preview.yaml}</TextBlock></Section> : null}
  </div>;
}
