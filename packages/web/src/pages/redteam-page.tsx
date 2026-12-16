import { newEvaluation } from "@/redteam/evaluation";
import { EvaluationStart } from "@/redteam/evaluation-start";
import { useDeferredValue, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowUpRight, ChartNoAxesCombined, ChevronDown, ChevronRight, Files, FolderOpen, Plus, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { CapySearchIcon } from "@/ui/icons/capy";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Disclosure } from "@/ui/components/disclosure";
import { StatusBadge } from "@/ui/components/status-badge";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { useRedteamConfig, useRedteamRuns } from "@/redteam/api";
import { TrendChart } from "@/redteam/components";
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
  const [params] = useSearchParams();
  const example = withConfig("/redteam", config, { example: "comparison" });
  if (params.get("example") === "comparison") return <>
    <PageHeader title="Example comparison" actions={
      <Button variant="ghost" size="sm" render={<Link to={withConfig("/redteam", config)} />}><ArrowLeft />Project runs</Button>
    } />
    <EvaluationStart />
  </>;
  const resources = [
    { label: "Prompt files", description: "Versions in this project", icon: FolderOpen, to: "/prompts" },
    { label: "Prompt library", description: "Prompts used in past runs", icon: Files, to: withConfig("/redteam/prompts", config) },
    { label: "Red teaming setup", description: "Project configuration", icon: ShieldCheck, to: withConfig("/redteam/setup", config) },
  ];
  return <>
    <PageHeader title="Evaluations" actions={<>
      <ImportRunButton config={config} />
      <RunButton config={config} variant="secondary" />
      <Button variant="accent" size="sm" render={<Link to={newEvaluation} />}><Plus />New evaluation</Button>
    </>} />
    <div className="flex min-w-0 flex-col gap-5">
      <RedteamJobsStrip config={config} />
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading runs" />
        : <>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium">Project runs</h2>
            {query.data.runs.length > 0 && <Button variant="ghost" size="sm" render={<Link to={example} />}>View example<ArrowUpRight /></Button>}
          </div>
          {query.data.runs.length === 0 ? <Card className="items-center gap-2 px-5 py-12 text-center">
            <div className="mb-2 flex size-11 items-center justify-center rounded-md border border-border-1 bg-secondary">
              <ChartNoAxesCombined className="size-5 text-muted-foreground-1" aria-hidden="true" />
            </div>
            <h3 className="text-base font-medium">No runs yet</h3>
            <p className="text-sm text-muted-foreground-1">Create an evaluation or import a run to compare results here.</p>
            <Button variant="outline" size="sm" className="mt-3" render={<Link to={example} />}>View example<ArrowUpRight /></Button>
          </Card> : <RunsBody data={query.data} config={config} />}
          <Skipped data={query.data} />
        </>}
    </div>
    <nav aria-label="Evaluation resources" className="grid gap-3 md:grid-cols-3">
      {resources.map(({ label, description, icon: Icon, to }) => <Link key={to} to={to}
        className="flex items-center gap-3 rounded-md border border-border-1 p-4 outline-none hover:bg-secondary focus-visible:outline-ring-inset">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground-1" />
        <span className="min-w-0 flex-1 text-sm font-medium">{label}<span className="mt-0.5 block text-xs font-normal text-muted-foreground-1">{description}</span></span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground-2" />
      </Link>)}
    </nav>
  </>;
}

function Skipped({ data }: { data: RunsResponse }) {
  if (!data.skipped.length) return null;
  return <Disclosure summary={<span className="text-sm">{data.skipped.length} {data.skipped.length === 1 ? "file was" : "files were"} skipped</span>}>
    <ul className="space-y-1 py-2 text-xs text-muted-foreground-1">{data.skipped.map(item => <li key={item.id} className="break-words"><span className="font-mono">{item.id}</span>: {item.reason}</li>)}</ul>
  </Disclosure>;
}

const KIND_OPTIONS = [{ value: "", label: "All kinds" }, { value: "attack", label: "Attack" }, { value: "eval", label: "Eval" }];
const STATUS_OPTIONS = [{ value: "", label: "Any status" }, { value: "fail", label: "Has failures" }, { value: "clean", label: "No failures" }, { value: "inconclusive", label: "Has inconclusive" }];

function RunsBody({ data, config }: { data: RunsResponse; config: string | undefined }) {
  const [filters, setFilters] = useState<RunFilters>(NO_FILTERS);
  const text = useDeferredValue(filters.text);
  const targets = useMemo(() => runTargets(data.runs), [data.runs]);
  const teams = useMemo(() => runTeams(data.runs), [data.runs]);
  const shown = useMemo(() => filterRuns(data.runs, { ...filters, text }), [data.runs, filters, text]);
  const set = (patch: Partial<RunFilters>) => setFilters(previous => ({ ...previous, ...patch }));
  const [showFilters, setShowFilters] = useState(false);
  const count = [filters.kind, filters.status, filters.team, filters.target].filter(Boolean).length;
  return <>
    {data.truncated ? <p role="status" className="text-sm text-muted-foreground-1">Showing the newest runs only.</p> : null}
    <section aria-label="Runs" className="flex min-w-0 flex-col gap-3">
      <div role="search" className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-32 flex-1">
          <CapySearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground-2" />
          <Input type="search" aria-label="Search runs" placeholder="Search runs" autoComplete="off" className="pl-8" value={filters.text} onChange={event => set({ text: event.target.value })} />
        </label>
        <Button variant="outline" aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
          <SlidersHorizontal />Filters{count ? ` (${count})` : ""}
        </Button>
        <span role="status" className="text-xs text-muted-foreground-2 tabular-nums">{shown.length} of {data.runs.length} runs</span>
      </div>
      {showFilters && <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Select aria-label="Kind" className="w-full" value={filters.kind} onValueChange={value => set({ kind: value as RunFilters["kind"] })} options={KIND_OPTIONS} />
        <Select aria-label="Status" className="w-full" value={filters.status} onValueChange={value => set({ status: value as RunFilters["status"] })} options={STATUS_OPTIONS} />
        {targets.length > 1 ? <Select aria-label="Target" className="w-full" value={filters.target} onValueChange={value => set({ target: value })} options={[{ value: "", label: "All targets" }, ...targets.map(target => ({ value: target, label: target }))]} /> : null}
        {teams.length ? <Select aria-label="Team" className="w-full" value={filters.team} onValueChange={value => set({ team: value })} options={[{ value: "", label: "All teams" }, ...teams.map(team => ({ value: team, label: team })), { value: SHARED_TEAM, label: "Shared (no team)" }]} /> : null}
      </div>}
      {shown.length === 0 ? <EmptyState variant="fill" title="No matching runs" action={
        <Button size="sm" variant="outline" onClick={() => setFilters(NO_FILTERS)}>Clear filters</Button>
      } /> : <ul className="divide-y divide-border-1 rounded-md border border-border-1 bg-card">
        {shown.map(run => <li key={run.id}>
          <Link to={withConfig(`/redteam/runs/${encodeURIComponent(run.id)}`, config)}
            className="flex flex-col gap-3 rounded-md p-4 text-sm outline-none hover:bg-secondary focus-visible:outline-ring-inset sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate font-medium">{run.description || run.configFile || run.id}</span>
                <StatusBadge appearance="outline">{run.kind === "eval" ? "Evaluation" : "Red team"}</StatusBadge>
                {run.team && <StatusBadge appearance="outline">{run.team}</StatusBadge>}
              </div>
              <div className="mt-1 truncate text-xs text-muted-foreground-1" title={run.configFile || run.id}>
                {displayTime(run.createdAt)}{run.targets.length ? " · " + run.targets.join(", ") : ""}
              </div>
              <RunTags tags={run.tags} className="mt-1 flex flex-wrap gap-1" />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
              <span>{run.pass}/{run.total} passed</span>
              <span title="Failure rate excludes inconclusive cases" className={run.fail ? "text-foreground font-medium" : "text-muted-foreground-1"}>{run.fail} failed{run.fail > 0 && run.rate != null ? ` (${percent(run.rate)})` : ""}</span>
              {run.inconclusive > 0 && <span className="text-muted-foreground-1">{run.inconclusive} inconclusive</span>}
              <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground-2" />
            </div>
          </Link>
        </li>)}
      </ul>}
    </section>
    {shown.length > 1 && <Disclosure className="group" triggerClassName="flex items-center gap-2 text-sm text-muted-foreground-1" contentClassName="pt-4"
      summary={<><ChevronDown className="size-4 -rotate-90 group-data-[expanded]:rotate-0" />Failure rate over time</>}>
      <TrendChart runs={shown} config={config} />
    </Disclosure>}
  </>;
}
