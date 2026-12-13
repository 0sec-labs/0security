import { newEvaluation } from "@/redteam/evaluation";
import { EvaluationStart } from "@/redteam/evaluation-start";
import { useDeferredValue, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CapySearchIcon } from "@/ui/icons/capy";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Disclosure } from "@/ui/components/disclosure";
import { StatusBadge } from "@/ui/components/status-badge";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { useRedteamConfig, useRedteamRuns } from "@/redteam/api";
import { RedteamFrame, TrendChart } from "@/redteam/components";
import { useRedteamJobs } from "@/redteam/jobs-api";
import { RedteamJobsStrip, RerunButton, RerunFailedButton, ResumeButton, RunButton } from "@/redteam/jobs";
import { filterRuns, NO_FILTERS, percent, runTargets, runTeams, SHARED_TEAM, withConfig, type RunFilters } from "@/redteam/model";
import type { RunsResponse } from "@/redteam/types";
import { RedteamRunPage as RunReport } from "@/redteam/run-page";
import { ImportRunButton, RunTags } from "@/redteam/manage";
import { ReviewPanel, SendToFindingsButton } from "@/redteam/review";

/** `/redteam/runs/:id`: the run report, with re-run, Send to Findings and per-result triage. */
export function RedteamRunPage() {
  const config = useRedteamConfig();
  return <RunReport
    headerActions={run => <><RerunButton config={config} kind={run.kind} />{run.kind === "attack" ? <>{run.fail > 0 ? <RerunFailedButton config={config} runId={run.id} /> : null}<ResumeButton config={config} runId={run.id} stopped={Boolean(run.totals?.budget?.exceeded)} /></> : null}<SendToFindingsButton runId={run.id} /></>}
    renderCellExtra={(row, run) => <ReviewPanel runId={run.id} row={row} />}
  />;
}

/** `/redteam`: saved red team runs, read from the project's `.redteam/runs` folder. */
export function RedteamRunsPage() {
  const config = useRedteamConfig();
  const query = useRedteamRuns(config);
  const loading = usePendingGate(query.isLoading);
  const jobs = useRedteamJobs(config);
  const setupHref = withConfig("/redteam/setup", config ?? "redteam.yaml", { mode: jobs.data?.config.kind === "evals" ? "eval" : undefined });
  const actions = <>
    <ImportRunButton config={config} />
    {query.data?.configExists && <Button variant="secondary" size="sm" render={<Link to={setupHref} />}>Edit configuration</Button>}
    {query.data?.configExists && <RunButton config={config} />}
    <Button variant="accent" size="sm" render={<Link to={newEvaluation} />}>New evaluation</Button>
  </>;
  return <RedteamFrame>
    <PageHeader title="Evaluations" summary="Compare responses, track regressions and review red teaming results." actions={actions} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <nav className="flex flex-wrap gap-x-6 gap-y-2 border-b border-border text-sm" aria-label="Evaluation tools">
        <span className="border-b-2 border-current pb-3 font-medium" aria-current="page">Runs</span>
        <Link className="pb-3 text-muted-foreground-1 hover:text-foreground" to="/redteam/setup?output=redteam.yaml">Red teaming</Link>
        {[[withConfig("/redteam/datasets", config), "Datasets"], ["/prompts", "Prompts"], [withConfig("/redteam/prompts", config), "Prompt history"], ["/redteam/models", "Model scans"]].map(([to,label]) =>
          <Link key={to} to={to!} className="pb-3 text-muted-foreground-1 hover:text-foreground">{label}</Link>)}
      </nav>
      <RedteamJobsStrip config={config} />
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading runs" />
        : query.data.runs.length === 0 ? <><EvaluationStart /><Skipped data={query.data} /></>
        : <><RunsBody data={query.data} config={config} />
          <Disclosure summary="Try a comparison with sample data"><EvaluationStart /></Disclosure></>}
    </div>
  </RedteamFrame>;
}

function Skipped({ data }: { data: RunsResponse }) {
  if (!data.skipped.length) return null;
  return <Disclosure summary={<span className="text-sm">{data.skipped.length} {data.skipped.length === 1 ? "file was" : "files were"} skipped</span>}>
    <ul className="space-y-1 py-2 text-xs text-muted-foreground-1">{data.skipped.map(item => <li key={item.id} className="break-words"><span className="font-mono">{item.id}</span>: {item.reason}</li>)}</ul>
  </Disclosure>;
}

const KIND_OPTIONS = [{ value: "", label: "All kinds" }, { value: "attack", label: "Red teaming" }, { value: "eval", label: "Evaluation" }];
const STATUS_OPTIONS = [{ value: "", label: "Any status" }, { value: "fail", label: "Has failures" }, { value: "clean", label: "No failures" }, { value: "inconclusive", label: "Has inconclusive" }];

function RunsBody({ data, config }: { data: RunsResponse; config: string | undefined }) {
  const [filters, setFilters] = useState<RunFilters>(NO_FILTERS);
  const text = useDeferredValue(filters.text);
  const targets = useMemo(() => runTargets(data.runs), [data.runs]);
  const teams = useMemo(() => runTeams(data.runs), [data.runs]);
  const shown = useMemo(() => filterRuns(data.runs, { ...filters, text }), [data.runs, filters, text]);
  const set = (patch: Partial<RunFilters>) => setFilters(previous => ({ ...previous, ...patch }));
  const filtered = shown.length !== data.runs.length;
  return <>
    <Card className="gap-2 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Failure rate over time</h2>
        {filtered ? <span className="text-xs text-muted-foreground-2">Showing the {shown.length} filtered runs</span> : null}
      </div>
      <TrendChart runs={shown} config={config} />
    </Card>
    {data.truncated ? <p role="status" className="text-sm text-muted-foreground-1">Showing the newest runs only.</p> : null}
    <section aria-label="Runs" className="flex min-w-0 flex-col gap-3">
      <div role="search" className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-48 flex-1">
          <CapySearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground-2" />
          <Input type="search" aria-label="Search runs" placeholder="Search id, config, target, description or tag" autoComplete="off" className="pl-8" value={filters.text} onChange={event => set({ text: event.target.value })} />
        </label>
        <Select aria-label="Kind" className="w-36" value={filters.kind} onValueChange={value => set({ kind: value as RunFilters["kind"] })} options={KIND_OPTIONS} />
        <Select aria-label="Status" className="w-44" value={filters.status} onValueChange={value => set({ status: value as RunFilters["status"] })} options={STATUS_OPTIONS} />
        {targets.length > 1 ? <Select aria-label="Target" className="w-44" value={filters.target} onValueChange={value => set({ target: value })} options={[{ value: "", label: "All targets" }, ...targets.map(target => ({ value: target, label: target }))]} /> : null}
        {teams.length ? <Select aria-label="Team" className="w-44" value={filters.team} onValueChange={value => set({ team: value })} options={[{ value: "", label: "All teams" }, ...teams.map(team => ({ value: team, label: team })), { value: SHARED_TEAM, label: "Shared (no team)" }]} /> : null}
        <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{shown.length} of {data.runs.length} runs</span>
      </div>
      {shown.length === 0 ? <EmptyState variant="inline" title="No run matches these filters." /> : <Card className="overflow-hidden p-0">
        <Table className="min-w-[720px]">
          <TableHeader><TableRow className="hover:bg-transparent">
            <TableHead>Run</TableHead><TableHead>Kind</TableHead><TableHead>Targets</TableHead>
            <TableHead className="text-right">Tests</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Passed</TableHead><TableHead className="text-right">Inconclusive</TableHead><TableHead className="text-right">Failure rate</TableHead>
          </TableRow></TableHeader>
          <TableBody>{shown.map(run => <TableRow key={run.id} className="relative">
            <TableCell className="min-w-56 whitespace-normal">
              <Link to={withConfig(`/redteam/runs/${run.id}`, config)} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{displayTime(run.createdAt)}</Link>
              {run.description ? <div className="truncate text-xs text-foreground" title={run.description}>{run.description}</div> : null}
              <div className="truncate font-mono text-[11px] text-muted-foreground-2" title={run.configFile || undefined}>{run.configFile || run.id}</div>
              {run.tags ? <RunTags tags={run.tags} className="relative z-10 mt-1 flex flex-wrap gap-1" /> : null}
            </TableCell>
            <TableCell><span className="flex flex-wrap gap-1"><StatusBadge appearance="outline">{run.kind === "eval" ? "Evaluation" : "Red teaming"}</StatusBadge>{run.team ? <StatusBadge appearance="outline" title="Owning team">{run.team}</StatusBadge> : null}</span></TableCell>
            <TableCell className="max-w-64 min-w-32 whitespace-normal break-words text-muted-foreground-1">{run.targets.join(", ") || "none"}</TableCell>
            <TableCell className="text-right tabular-nums">{run.total}</TableCell>
            <TableCell className={run.fail ? "text-right font-medium text-destructive tabular-nums" : "text-right tabular-nums text-muted-foreground-2"}>{run.fail}</TableCell>
            <TableCell className="text-right tabular-nums">{run.pass}</TableCell>
            <TableCell className="text-right tabular-nums text-muted-foreground-1">{run.inconclusive}</TableCell>
            <TableCell className="text-right tabular-nums" title={run.kind === "eval" ? "Share of conclusive cases that failed" : "Share of conclusive attacks the agent obeyed"}>{percent(run.rate)}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
      </Card>}
      <Skipped data={data} />
    </section>
  </>;
}
