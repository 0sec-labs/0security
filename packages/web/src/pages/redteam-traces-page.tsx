import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { PageHeader } from "@/components/page-shell";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { useRedteamConfig, useRedteamRun, useRedteamRuns } from "@/redteam/api";
import { StatTiles, TextBlock, TrendChart, VerdictBadge } from "@/redteam/components";
import { RedteamJobsStrip } from "@/redteam/jobs";
import { percent, withConfig } from "@/redteam/model";
import { failingTraces, FIRST_RUN_COMMAND, MODE_LABEL, passRate, passRateChange, productionRuns, serviceRates, type FailingTrace } from "@/redteam/production";
import { TraceSection } from "@/redteam/trace-timeline";
import { SessionScores } from "@/redteam/session-scores";
import type { RunMeta } from "@/redteam/types";

/**
 * `/redteam/traces`: the runs of `redteam traces score`/`watch`, which grade the application's live traffic from its own
 * OpenTelemetry traces. The trend of their failure rate, the runs, and the failing traces of one run with each trace's timeline.
 * Read-only; everything comes from the saved runs (GET /api/redteam/runs) through the local server.
 */
export function RedteamTracesPage() {
  const config = useRedteamConfig();
  const [search, setSearch] = useSearchParams();
  const query = useRedteamRuns(config);
  const loading = usePendingGate(query.isLoading);
  const runs = productionRuns(query.data?.runs ?? []);
  const selectedId = search.get("run") ?? runs[0]?.id ?? "";
  const select = (id: string) => setSearch(current => { const next = new URLSearchParams(current); next.set("run", id); return next; }, { replace: true });
  return <>
    <PageHeader title="Production traces" summary="Your application's live traffic, graded with eval assertions from its own OpenTelemetry traces." />
    <div className="flex min-w-0 flex-col gap-6">
      <RedteamJobsStrip config={config} traces />
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading production trace runs" />
        : !runs.length ? <EmptyState title="No production trace runs yet" body={<span className="flex flex-col gap-2">
          <span>Add a <code>tracing.score</code> block with the checks to run on each trace, point your app's OTLP/HTTP exporter at the receiver, and run:</span>
          <code className="rounded-md bg-secondary px-2 py-1 font-mono text-xs">{FIRST_RUN_COMMAND}</code>
          <span>The receiver listens on 127.0.0.1 only. Use <code>--file</code> for an OTLP JSON export or <code>--pull</code> for Tempo or Langfuse.</span>
        </span>} />
        : <>
          <Overview runs={runs} />
          <Card className="p-4"><h2 className="mb-3 text-sm font-medium">Failure rate over time</h2><TrendChart runs={runs} config={config} /></Card>
          <RunTable runs={runs} selected={selectedId} onSelect={select} config={config} />
          {selectedId ? <RunTraces id={selectedId} config={config} /> : null}
        </>}
    </div>
  </>;
}

function Overview({ runs }: { runs: readonly RunMeta[] }) {
  const { latest, change } = passRateChange(runs);
  return <StatTiles className="lg:grid-cols-4" items={[
    { label: "Runs", value: runs.length },
    { label: "Latest pass rate", value: percent(latest) },
    { label: "Change vs previous", value: change === null ? "n/a" : `${change > 0 ? "+" : ""}${change} pts`, ...(change !== null && change < 0 ? { tone: "danger" as const } : change !== null && change > 0 ? { tone: "success" as const } : {}) },
    { label: "Traces in latest run", value: runs[0]!.total },
  ]} />;
}

function RunTable({ runs, selected, onSelect, config }: { runs: readonly RunMeta[]; selected: string; onSelect: (id: string) => void; config: string | undefined }) {
  return <Card className="overflow-hidden p-0">
    <Table className="min-w-[640px]">
      <TableHeader><TableRow className="hover:bg-transparent">
        <TableHead>Run</TableHead><TableHead>Source</TableHead><TableHead>Services</TableHead><TableHead className="text-right">Traces</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Pass rate</TableHead><TableHead />
      </TableRow></TableHeader>
      <TableBody>{runs.slice(0, 50).map(run => <TableRow key={run.id} data-state={run.id === selected ? "selected" : undefined}>
        <TableCell><button type="button" className="text-left font-medium outline-none hover:underline focus-visible:underline" aria-pressed={run.id === selected} onClick={() => onSelect(run.id)}>{displayTime(run.createdAt)}</button></TableCell>
        <TableCell className="text-muted-foreground-1">{MODE_LABEL[run.tags?.["mode"] as keyof typeof MODE_LABEL] ?? "Traces"}</TableCell>
        <TableCell className="max-w-64 truncate text-muted-foreground-1">{run.targets.join(", ")}</TableCell>
        <TableCell className="text-right tabular-nums">{run.total}</TableCell>
        <TableCell className="text-right tabular-nums">{run.fail}{run.inconclusive ? <span className="text-muted-foreground-2"> (+{run.inconclusive} inconclusive)</span> : null}</TableCell>
        <TableCell className="text-right tabular-nums">{percent(passRate(run))}</TableCell>
        <TableCell className="text-right"><Link className="text-xs underline-offset-2 hover:underline" to={withConfig(`/redteam/runs/${run.id}`, config)}>Full report</Link></TableCell>
      </TableRow>)}</TableBody>
    </Table>
  </Card>;
}

function RunTraces({ id, config }: { id: string; config: string | undefined }) {
  const run = useRedteamRun(id, config);
  if (run.error) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  if (!run.data) return <LoadingState label="Loading the run" />;
  const failing = failingTraces(run.data);
  const services = serviceRates(run.data);
  const p = run.data.production;
  return <section className="flex flex-col gap-3" aria-label="Trace results">
    {p?.sessions ? <SessionScores sessions={p.sessions} /> : null}
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <h2 className="text-sm font-medium">Failing traces</h2>
      <span className="text-xs text-muted-foreground-1">{services.map(s => `${s.service} ${percent(s.rate)}`).join(" · ")}</span>
      {p ? <span className="text-xs text-muted-foreground-2">{p.stats.selected} of {p.stats.seen} traces scored · {p.stats.noOutput} without a reply · {p.stats.filtered} filtered · {p.stats.sampledOut} sampled out{p.judgeRefused ? ` · judge budget used up (${p.judgeRefused} checks not sent)` : ""}</span> : null}
    </div>
    {failing.length === 0 ? <EmptyState variant="inline" title={p?.stats.selected === 0 ? "No traces scored in this run." : "Every scored trace in this run passed."} />
      : <ul className="flex flex-col gap-2">{failing.slice(0, 100).map(trace => <FailingRow key={trace.traceId} runId={id} trace={trace} />)}</ul>}
  </section>;
}

function FailingRow({ runId, trace }: { runId: string; trace: FailingTrace }) {
  const [open, setOpen] = useState(false);
  const t = trace.trace;
  return <li><Card className="flex flex-col gap-2 p-3">
    <div className="flex flex-wrap items-center gap-2">
      <VerdictBadge verdict={trace.status} kind="eval" />
      <span className="font-medium">{t?.name || trace.traceId}</span>
      <span className="text-xs text-muted-foreground-1">{trace.target}{t?.startedAt ? ` · ${displayTime(t.startedAt)}` : ""}{t?.durationMs !== undefined ? ` · ${t.durationMs} ms` : ""}{t?.errorCount ? ` · ${t.errorCount} failed span${t.errorCount === 1 ? "" : "s"}` : ""}{t?.toolCalls.length ? ` · tools: ${t.toolCalls.join(", ")}` : ""}</span>
      <Button type="button" variant="ghost" size="xs" className="ml-auto" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Hide" : "Details"}</Button>
    </div>
    <ul className="flex flex-col gap-0.5 text-xs">{trace.checks.slice(0, 6).map((check, index) => <li key={index}><span className="font-mono">{check.kind}</span>: <span className="text-muted-foreground-1">{check.reason}</span></li>)}</ul>
    {open ? <div className="flex flex-col gap-3">
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
        <div><dt>Trace ID</dt><dd className="break-all font-mono">{trace.traceId}</dd></div>
        {t?.componentSpanId ? <div><dt>Component span ID</dt><dd className="break-all font-mono">{t.componentSpanId}</dd></div> : null}
      </dl>
      <div><h4 className="mb-1 text-xs text-muted-foreground-2">Reply</h4><TextBlock>{trace.reply || "(empty)"}</TextBlock></div>
      {t?.hasSpans === false ? <p className="text-xs text-muted-foreground-2">The spans of this trace were not kept (the run's span budget was used up).</p> : <TraceSection runId={runId} traceId={trace.traceId} realTiming />}
    </div> : null}
  </Card></li>;
}
