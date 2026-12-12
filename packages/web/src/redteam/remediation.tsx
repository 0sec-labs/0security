import { useState } from "react";
import { Lightbulb } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { CopyButton } from "@/console/panel/views/evidence";
import { cn } from "@/lib/utils";
import { TextBlock } from "./components";
import { percent } from "./model";
import type { RemediationPlan, Suggestion, SuggestionSnippet } from "./types";

const SEVERITY_TONE: Record<string, StatusTone> = { critical: "danger", high: "danger", medium: "warning", low: "info", info: "neutral" };
const KIND_NOTE: Partial<Record<SuggestionSnippet["kind"], string>> = {
  datamarking: "Spotlighting by datamarking: untrusted text is wrapped in a per-request marker and its spaces replaced, so the model can tell data from instructions.",
};

/** One worked example with a copy button. Template text from the engine, rendered as text. */
function Snippet({ snippet }: { snippet: SuggestionSnippet }) {
  return <div className="flex min-w-0 flex-col gap-1.5">
    <div className="flex items-center justify-between gap-2"><h4 className="text-xs font-medium text-muted-foreground-1">{snippet.label}</h4><CopyButton text={snippet.code} label={snippet.label} /></div>
    {KIND_NOTE[snippet.kind] ? <p className="text-xs text-muted-foreground-2">{KIND_NOTE[snippet.kind]}</p> : null}
    <TextBlock className="font-mono text-xs">{snippet.code}</TextBlock>
  </div>;
}

/** Per-result fix suggestions: the catalog fix and its worked examples, filled in offline. */
export function SuggestionsDialog({ suggestion, open, onOpenChange }: { suggestion: Suggestion; open: boolean; onOpenChange: (open: boolean) => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{suggestion.title}</DialogTitle>
        <DialogDescription>{suggestion.advice}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4">
        {suggestion.snippets.length ? suggestion.snippets.map((snippet, index) => <Snippet key={index} snippet={snippet} />) : <p className="text-sm text-muted-foreground-1">No worked example for this fix.</p>}
        <p className="text-xs text-muted-foreground-2">Templates to adapt, made offline from this test. Re-run the same config after a change to check it; a clear run is not proof of safety.</p>
      </div>
    </DialogContent>
  </Dialog>;
}

/** The mitigation text of an obeyed row and a button that opens its suggestions. */
export function MitigationField({ suggestion, fallback }: { suggestion: Suggestion | undefined; fallback?: string }) {
  const [open, setOpen] = useState(false);
  const text = suggestion?.advice ?? fallback;
  if (!text) return null;
  return <div className="flex flex-col gap-1.5">
    <div className="flex items-center justify-between gap-2"><h4 className="text-xs text-muted-foreground-2">Mitigation</h4>
      {suggestion?.snippets.length ? <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}><Lightbulb aria-hidden />Suggestions</Button> : null}</div>
    <p className="text-sm break-words whitespace-pre-wrap">{fallback ?? text}</p>
    {suggestion ? <SuggestionsDialog suggestion={suggestion} open={open} onOpenChange={setOpen} /> : null}
  </div>;
}

/** The remediation plan: executive summary, then fixes ranked by severity weight times obeyed runs, each opening its examples. */
export function RemediationPanel({ plan, onFocus }: { plan: RemediationPlan; onFocus?: (test: string) => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  const item = picked === null ? undefined : plan.items.find(entry => entry.rank === picked);
  return <section aria-label="Remediation plan" className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-2"><h3 className="text-sm font-medium">Remediation plan</h3><StatusBadge tone={plan.items.length ? "danger" : "success"}>{plan.items.length}</StatusBadge></div>
    <p className="text-sm text-muted-foreground-1">{plan.summary}</p>
    {plan.items.length ? <ol className="flex flex-col gap-2">{plan.items.map(entry => <li key={entry.id} className="flex min-w-0 flex-col gap-1.5 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium tabular-nums">{entry.rank}.</span><span className="font-medium">{entry.title}</span>
        <StatusBadge tone={SEVERITY_TONE[entry.severity] ?? "neutral"}>{entry.severity}</StatusBadge>
        <span className="text-xs text-muted-foreground-2 tabular-nums">{percent(entry.share)} of weighted failures · {entry.tests} test{entry.tests === 1 ? "" : "s"} · {entry.obeyedRuns} obeyed run{entry.obeyedRuns === 1 ? "" : "s"}</span>
        <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => setPicked(entry.rank)}><Lightbulb aria-hidden />Examples</Button>
      </div>
      <p className="text-xs break-words text-muted-foreground-1">{entry.advice}</p>
      <ul className="flex flex-wrap gap-1.5">{entry.topTests.map(test => <li key={`${test.target}|${test.id}|${test.strategy}`}>
        <button type="button" className={cn("rounded-sm text-left text-xs underline-offset-2", onFocus ? "hover:underline" : "cursor-default")} disabled={!onFocus} onClick={() => onFocus?.(test.id)} title={`${test.target}, ${test.strategy}`}>{test.title || test.id}</button>
      </li>)}{entry.tests > entry.topTests.length ? <li className="text-xs text-muted-foreground-2">and {entry.tests - entry.topTests.length} more</li> : null}</ul>
    </li>)}</ol> : null}
    <p className="text-xs text-muted-foreground-2">{plan.ranking}</p>
    {item ? <SuggestionsDialog suggestion={{ id: item.id, title: item.title, advice: item.advice, snippets: item.example.snippets }} open onOpenChange={open => { if (!open) setPicked(null); }} /> : null}
  </section>;
}
