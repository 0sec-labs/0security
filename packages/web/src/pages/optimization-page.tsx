import { TestingCommand } from "@/redteam/testing-command";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useBackendApi } from "@/api";
import { PageHeader } from "@/components/page-shell";
import { ErrorState, LoadingState } from "@/components/state-panel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api-error";
import { displayTime } from "@/lib/display-time";
import { short, useOptimizationRun, usePromptHistory, useRecordCandidate, useRollback, useSetLabel } from "@/prompts/api";
import { ImprovementReview } from "@/prompts/improvement-review";
import { savingsTarget, compareVariants, splitCases, versionOf, type OptimizationRun } from "@/prompts/optimization";
import { useRedteamConfig, useRedteamRuns } from "@/redteam/api";
import { withConfig } from "@/redteam/model";
import { GenerateVariants } from "@/prompts/generate-variants";
import { RedteamJobsStrip } from "@/redteam/jobs";
import { toast } from "@/ui/components/toast";

export function OptimizationPage() {
  const config = useRedteamConfig();
  const query = useRedteamRuns(config);
  const { client } = useBackendApi();
  const [search, setSearch] = useSearchParams();
  const runs = query.data?.runs.filter(run => run.kind === "eval") ?? [];
  const selected = search.has("run") ? runs.find(run => run.id === search.get("run")) : runs[0];
  return <>
    <PageHeader title="Prompt optimization" summary="Compare prompt changes on the same cases before choosing a version."
      actions={<><Button size="sm" variant="outline" render={<Link to="/prompts" />}>Prompt files</Button><GenerateVariants key={JSON.stringify([client.backendId, config, selected?.id])} config={config} source={selected} /></>} />
    <RedteamJobsStrip config={config} security={false} sameConfig savings={savingsTarget(search)} runningOnly={search.has("run")} />
    {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      : !query.data ? <LoadingState label="Evaluations" />
      : selected ? <div className="flex min-w-0 flex-col gap-5">
        <Select label="Evaluation run" value={selected.id} onValueChange={id => {
          const params = new URLSearchParams(search);
          params.set("run", id);
          setSearch(params);
        }} options={runs.map(run => ({ value: run.id, label: (run.description || run.configFile) + " · " + displayTime(run.createdAt) + " · " + run.id.slice(-8) }))} />
        <Link className="self-start text-sm text-muted-foreground-1 underline underline-offset-4 hover:text-foreground" to={withConfig("/redteam/runs/" + encodeURIComponent(selected.id), config, { tab: "overview" })}>View quality, latency and cost</Link>
        <Run key={JSON.stringify([client.backendId, config, selected.id])} id={selected.id} />
      </div> : search.has("run") ? <div className="space-y-3 text-sm">
        <p>This evaluation is unavailable.</p>
        <Button variant="outline" size="sm" render={<Link to={withConfig("/optimization", config)} />}>Show recent runs</Button>
      </div> : <Card className="items-center gap-3 px-5 py-12 text-center">
        <h2 className="text-base font-medium">Start with a baseline</h2>
        <p className="max-w-lg text-sm text-muted-foreground-1">Test your current prompt first. If you already have a test suite and a generation model, choose Auto-improve to try alternatives.</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button size="sm" variant="accent" render={<Link to={withConfig("/redteam", config)} />}>Go to evaluations</Button>
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>Refresh runs</Button>
        </div>
        <TestingCommand improve />
      </Card>}
  </>;
}

function Run({ id }: { id: string }) {
  const config = useRedteamConfig();
  const query = useOptimizationRun(id, config);
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <LoadingState label="Prompt variants" />;
  const prompts = Array.from(new Set(query.data.cells.map(cell => cell.prompt)));
  if (prompts.length === 0) return <p className="text-sm text-muted-foreground">Choose an evaluation with a prompt to compare.</p>;
  if (prompts.length === 1) return <Card className="items-center gap-3 px-5 py-10 text-center">
    <h2 className="text-base font-medium">One prompt tested</h2>
    <p className="max-w-lg text-sm text-muted-foreground-1">Choose Auto-improve to test alternatives against this baseline. Review changes on held-out cases before promoting a version.</p>
    <TestingCommand improve />
  </Card>;
  return <Variants run={query.data} prompts={prompts} id={id} />;
}

function Variants({ run, prompts, id }: { run: OptimizationRun; prompts: string[]; id: string }) {
  const first = run.suggestedPrompts.find(p => prompts.includes(p.from) && prompts.includes(p.id));
  const [baseline, setBaseline] = useState(first?.from ?? prompts[0]!);
  const [candidate, setCandidate] = useState(first?.id ?? prompts[1]!);
  const [filter, setFilter] = useState("All");
  const [limit, setLimit] = useState(50);
  const [scope, setScope] = useState("all");
  const split = useMemo(() => splitCases(run.cells), [run.cells]);
  const selectedCells = scope === "holdout" ? split.holdout : scope === "development" ? split.development : run.cells;
  const result = useMemo(() => compareVariants(selectedCells, baseline, candidate), [selectedCells, baseline, candidate]);
  const rows = result.rows.filter(row => filter === "All" || row.change === filter);
  const options = prompts.map(value => ({ value, label: value }));
  const reset = () => { setLimit(50); setFilter("All"); };
  const suggestion = run.suggestedPrompts.find(p => p.id === candidate);
  const source = useMemo(() => versionOf(run.cells, suggestion?.from ?? candidate), [run.cells, suggestion, candidate]);
  return <>
    <div className="grid gap-3 sm:grid-cols-2">
      <Select label="Baseline" options={options} value={baseline} onValueChange={value => {
        if (value === candidate) setCandidate(baseline);
        setBaseline(value);
        reset();
      }} />
      <Select label="Candidate" options={options.filter(o => o.value !== baseline)} value={candidate} onValueChange={value => { setCandidate(value); reset(); }} />
    </div>
    <ImprovementReview run={run} baseline={baseline} onReview={(value, set) => {
      setCandidate(value);
      setScope(set);
      reset();
    }} />
    {suggestion && <Card className="gap-2 p-4">
      <h2 className="font-medium break-all">Suggested from {suggestion.from}</h2>
      <pre className="max-h-56 overflow-auto text-xs break-words whitespace-pre-wrap">{suggestion.template}</pre>
    </Card>}
    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground-1">
      <Select aria-label="Case set" size="sm" className="w-44" value={scope} onValueChange={value => { setScope(value); reset(); }}
        options={[{ value: "all", label: "All cases" }, { value: "development", label: "Development" }, { value: "holdout", label: "Holdout" }]} />
      <span>Case IDs determine a fixed split. About 20% are reserved from failure guidance.</span>
    </div>
    {result.excluded > 0 && <p className="text-sm text-muted-foreground">Excluded {result.excluded} case and target pairs with missing, duplicate or inconclusive results.</p>}
    {!result.rows.length ? <p>{scope === "holdout" && !selectedCells.length ? "No case IDs in this run fall in the holdout set." : "No comparable results for these prompts."}</p> : <>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <strong>{result.beforePass} → {result.afterPass} of {result.rows.length} passed</strong>
        <span className="text-success">{result.improvements} improved</span>
        <span className={result.regressions ? "text-danger" : "text-muted-foreground"}>{result.regressions} regressed</span>
        <span title="Total target costs for comparable pairs. Missing prices are excluded from comparison.">
          Target cost {result.beforeCost === null || result.afterCost === null ? "unavailable" : `$${result.beforeCost.toFixed(5)} → $${result.afterCost.toFixed(5)}`}
        </span>
        <Select aria-label="Filter results" className="w-40" size="sm" value={filter} onValueChange={value => { setFilter(value); setLimit(50); }}
          options={["All", "Regression", "Improved", "Unchanged"].map(value => ({ value, label: value }))} />
      </div>
      <section aria-label="Case comparisons" className="divide-y divide-border-1 rounded-md border border-border-1">
        {!rows.length && <p className="p-4 text-sm">No matching cases.</p>}
        {rows.slice(0, limit).map(({ key, before, after, change }) => <div key={key} className="space-y-3 p-4 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <span className="break-all">{before.case} · {before.target}</span>
            <strong className={change === "Regression" ? "text-danger" : change === "Improved" ? "text-success" : "text-muted-foreground"}>{change}</strong>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">{[before, after].map(cell => <div key={cell.prompt} className="min-w-0">
            <p className="mb-1 text-xs text-muted-foreground">{cell.prompt === baseline ? "Baseline" : "Candidate"} · {cell.status}</p>
            <p className="max-h-40 overflow-auto break-words whitespace-pre-wrap">{cell.reply ?? "Reply unavailable"}</p>
          </div>)}</div>
        </div>)}
        {rows.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 50)}>Show more</Button>}
      </section>
      {source ? <Promotion key={JSON.stringify([scope, baseline, candidate, source.name, source.version, suggestion?.template])} runId={id} source={source} candidate={candidate} template={suggestion?.template} />
        : <p className="text-sm text-muted-foreground">To promote this candidate, evaluate a version from a prompt file.</p>}
    </>}
  </>;
}

function Promotion({ runId, source, candidate, template }: {
  runId: string; source: { name: string; version: string }; candidate: string; template: string | undefined;
}) {
  const config = useRedteamConfig();
  const record = useRecordCandidate(source.name, config);
  const history = usePromptHistory(source.name);
  const move = useSetLabel(source.name);
  const rollback = useRollback(source.name);
  const [label, setLabel] = useState("staging");
  const [confirm, setConfirm] = useState<"promote" | "rollback">();
  const version = template === undefined ? source.version : record.data?.version;
  const labels = history.data?.labels ?? {};
  const current = labels[label];
  const previous = history.data?.events.find(event => event.label === label)?.previous;
  const busy = move.isPending || rollback.isPending || history.isFetching;
  const success = (answer: { version: string }) => {
    toast({ kind: "success", title: label + " now points to " + short(answer.version) });
    setConfirm(undefined);
  };
  const fail = (error: Error) => {
    toast({ kind: "error", title: "Label unchanged", description: errorText(error, "Could not update label.") });
    setConfirm(undefined);
  };
  return <Card className="gap-3 p-5">
    <h2 className="font-medium break-all">Prompt file · <Link className="underline" to={"/prompts/" + source.name}>{source.name}</Link></h2>
    {history.error ? <ErrorState error={history.error} onRetry={() => void history.refetch()} />
      : !history.data ? <LoadingState label="Prompt versions" />
      : !version ? <>
        <p className="text-muted-foreground">Record this suggestion as a new version. Your working file and labels stay unchanged.</p>
        <Button className="self-start" size="sm" disabled={record.isPending} onClick={() => record.mutate({
          runId, promptId: candidate, sourceVersion: source.version, template: template!,
        })}>Save candidate</Button>
        {record.error && <p role="alert" className="text-danger">{errorText(record.error, "Could not save candidate.")}</p>}
      </> : <>
        <div className="flex flex-wrap items-center gap-3">
          <Select aria-label="Destination label" size="sm" className="w-44" value={label} disabled={busy || !!confirm} onValueChange={setLabel}
            options={Array.from(new Set(["staging", "production", ...Object.keys(labels)])).map(value => ({ value, label: value }))} />
          <span className="font-mono text-xs">{current ? short(current) : "New label"} → {short(version)}</span>
          {!confirm && <>
            <Button size="sm" disabled={busy || current === version} onClick={() => setConfirm("promote")}>{current === version ? "Promoted" : "Promote"}</Button>
            {previous && <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirm("rollback")}>Roll back</Button>}
          </>}
        </div>
        {confirm && <div className="flex flex-wrap items-center gap-2">
          <p>Move {label} to {short(confirm === "rollback" ? previous ?? "" : version)}? This affects apps reading this label.</p>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button variant="accent" size="sm" disabled={busy || (confirm === "rollback" && !previous)}
            onClick={() => confirm === "rollback"
              ? rollback.mutate(label, { onSuccess: success, onError: fail })
              : move.mutate({ version, label }, { onSuccess: success, onError: fail })}>
            {confirm === "rollback" ? "Confirm rollback" : "Confirm promotion"}
          </Button>
        </div>}
      </>}
  </Card>;
}
