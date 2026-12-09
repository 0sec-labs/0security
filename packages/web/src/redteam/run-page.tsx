import { Link, useParams, useSearchParams } from "react-router-dom";
import { Download } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { useReportDownload } from "@/components/report-export-control";
import { NotFound } from "@/ui/components/not-found";
import { StatusBadge } from "@/ui/components/status-badge";
import { ApiError } from "@/lib/api-error";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { displayTime } from "@/lib/display-time";
import { cn } from "@/lib/utils";
import { useRedteamCompare, useRedteamConfig, useRedteamRun, useRedteamRuns } from "./api";
import { RedteamFrame, StatTiles, VerdictBadge } from "./components";
import { ReportSummary, ReportView } from "./report-view";
import { defaultBaseline, exportFormats, withConfig } from "./model";
import type { Change, RunKind, RunMeta, RunView, Verdict } from "./types";

type Tab = "results" | "frameworks" | "compare";

/** `/redteam/runs/:id`: one saved run as a report: summary, categories and the result matrix; then framework coverage (attacks) and compare. */
export function RedteamRunPage() {
  const { id = "" } = useParams();
  const config = useRedteamConfig();
  const query = useRedteamRun(id, config);
  const [search, setSearch] = useSearchParams();
  useBreadcrumbLabel(query.data ? displayTime(query.data.createdAt) : undefined);
  if (query.isLoading) return <RedteamFrame><LoadingState label="Loading run" variant="detail" /></RedteamFrame>;
  if (query.error || !query.data) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return <RedteamFrame><div className="px-6 pt-12">{missing || !query.error ? <NotFound section="redteam" /> : <ErrorState error={query.error} onRetry={() => void query.refetch()} />}</div></RedteamFrame>;
  }
  const run = query.data;
  const eval_ = run.kind === "eval";
  const tabs: [Tab, string][] = [["results", eval_ ? "Matrix" : "Results"], ...(eval_ ? [] : [["frameworks", "Frameworks"] as [Tab, string]]), ["compare", "Compare"]];
  const asked = search.get("tab") as Tab | null;
  const tab: Tab = tabs.some(([value]) => value === asked) ? asked! : "results";
  const setTab = (next: Tab) => setSearch(previous => { const params = new URLSearchParams(previous); if (next === "results") params.delete("tab"); else params.set("tab", next); return params; }, { replace: true });
  return <RedteamFrame>
    <PageHeader title={displayTime(run.createdAt)}
      summary={<span className="break-words">{run.kind === "eval" ? "Eval run" : "Attack run"} · <span className="font-mono text-xs">{run.id}</span> · {run.configFile || "no config file"} · targets: {run.targets.join(", ") || "none"}</span>}
      actions={<ExportMenu run={run} config={config} />} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <ReportSummary run={run} />
      {run.warnings.length ? <p role="status" className="text-sm text-warning-foreground">{run.warnings.join(" ")}</p> : null}
      <Tabs value={tab} onValueChange={value => setTab(value as Tab)}>
        <TabsList aria-label="Run views">{tabs.map(([value, label]) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}</TabsList>
        <TabsContent value="results" className="pt-3"><ReportView key={run.id} run={run} /></TabsContent>
        {eval_ ? null : <TabsContent value="frameworks" className="pt-3"><FrameworksTab run={run} /></TabsContent>}
        <TabsContent value="compare" className="pt-3"><CompareTab run={run} config={config} /></TabsContent>
      </Tabs>
    </div>
  </RedteamFrame>;
}

function ExportMenu({ run, config }: { run: RunMeta; config: string | undefined }) {
  const { download, busy, error } = useReportDownload(withConfig(`/api/redteam/runs/${encodeURIComponent(run.id)}/export`, config));
  return <div className="flex flex-col items-end gap-1">
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="outline" size="sm" disabled={busy} />}><Download className="size-4" />{busy ? "Exporting…" : "Export"}</DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">{exportFormats(run.kind).map(([format, label]) => <DropdownMenu.Item key={format} onClick={() => void download(format)}>{label}</DropdownMenu.Item>)}</DropdownMenu.Content>
    </DropdownMenu>
    {error ? <span role="alert" className="max-w-64 text-xs text-destructive">{error}</span> : null}
  </div>;
}

const head = "text-xs font-medium text-muted-foreground-1";
const wrap = "whitespace-normal break-words";

const CONTROL_STATUS: Record<"fail" | "pass" | "untested", Verdict | "untested"> = { fail: "fail", pass: "pass", untested: "untested" };

function FrameworksTab({ run }: { run: RunView }) {
  if (!run.coverage.length) return <EmptyState variant="inline" title="No framework tags in this run." />;
  return <div className="flex min-w-0 flex-col gap-3">
    <Card className="overflow-hidden p-0">
      <Table className="min-w-[680px]">
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead className={head}>Framework</TableHead><TableHead className={head}>Control</TableHead><TableHead className={head}>Name</TableHead><TableHead className={head}>Status</TableHead><TableHead className={cn(head, "text-right")}>Tests</TableHead><TableHead className={cn(head, "text-right")}>Failed</TableHead>
        </TableRow></TableHeader>
        <TableBody>{run.coverage.map(row => <TableRow key={`${row.framework}\u0000${row.id}`}>
          <TableCell className={cn(wrap, "align-top")}>{row.framework}</TableCell>
          <TableCell className="align-top font-mono text-xs">{row.id}</TableCell>
          <TableCell className={cn(wrap, "min-w-56 align-top")}>{row.name}{row.rationale ? <span className="mt-0.5 block text-xs text-muted-foreground-2">{row.rationale}</span> : null}</TableCell>
          <TableCell className="align-top"><VerdictBadge verdict={CONTROL_STATUS[row.status]} kind={run.kind} label={row.status} /></TableCell>
          <TableCell className="text-right align-top tabular-nums">{row.tests}</TableCell>
          <TableCell className={cn("text-right align-top tabular-nums", row.failed ? "font-medium text-destructive" : "text-muted-foreground-2")}>{row.failed}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </Card>
  </div>;
}

function CompareTab({ run, config }: { run: RunView; config: string | undefined }) {
  const runs = useRedteamRuns(config);
  const [search, setSearch] = useSearchParams();
  const same = (runs.data?.runs ?? []).filter(item => item.kind === run.kind && item.id !== run.id);
  const asked = search.get("against") ?? undefined;
  const baseline = asked && same.some(item => item.id === asked) ? asked : defaultBaseline(runs.data?.runs ?? [], run);
  const comparison = useRedteamCompare(baseline, run.id, config);
  if (runs.isLoading) return <LoadingState label="Loading runs" />;
  if (runs.error) return <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;
  if (!same.length) return <EmptyState variant="inline" title={`Compare needs a second ${run.kind} run.`} />;
  const choose = (id: string) => setSearch(previous => { const params = new URLSearchParams(previous); params.set("against", id); return params; }, { replace: true });
  const data = comparison.data;
  return <div className="flex min-w-0 flex-col gap-4">
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-sm text-muted-foreground-1">Baseline</span>
      <Select aria-label="Baseline run" className="w-72" value={baseline ?? ""} onValueChange={choose} options={same.map(item => ({ value: item.id, label: `${displayTime(item.createdAt)} (${item.id.slice(-8)})` }))} />
    </div>
    {comparison.error ? <ErrorState error={comparison.error} onRetry={() => void comparison.refetch()} />
      : !data ? <LoadingState label="Comparing runs" />
      : <>
        <StatTiles items={[
          { label: "Regressions", value: data.regressions.length, ...(data.regressions.length ? { tone: "danger" as const } : {}) },
          { label: "Fixes", value: data.fixes.length, ...(data.fixes.length ? { tone: "success" as const } : {}) },
          { label: "Other changes", value: data.otherChanges.length },
          { label: "New tests", value: data.added.length },
          { label: "Removed", value: data.removed.length },
          { label: "Unchanged", value: data.unchanged },
        ]} />
        {!data.regressions.length && !data.fixes.length && !data.otherChanges.length ? <p className="text-sm text-muted-foreground-1">No changes.</p> : null}
        <ChangeTable title="Regressions" changes={data.regressions} kind={run.kind} tone="danger" />
        <ChangeTable title="Fixes" changes={data.fixes} kind={run.kind} tone="success" />
        <ChangeTable title="Other changes" changes={data.otherChanges} kind={run.kind} />
        <ChangeTable title="New tests" changes={data.added} kind={run.kind} />
        <ChangeTable title="Removed tests" changes={data.removed} kind={run.kind} />
        <p className="text-xs text-muted-foreground-2"><Link className="underline-offset-2 hover:underline" to={withConfig(`/redteam/runs/${data.a.id}`, config)}>Open the baseline run</Link></p>
      </>}
  </div>;
}

function ChangeTable({ title, hint, changes, kind, tone }: { title: string; hint?: string; changes: readonly Change[]; kind: RunKind; tone?: "danger" | "success" }) {
  if (!changes.length) return null;
  return <section aria-label={title} className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2"><h3 className="text-sm font-medium">{title}</h3><StatusBadge tone={tone ?? "neutral"}>{changes.length}</StatusBadge>{hint ? <span className="text-xs text-muted-foreground-2">{hint}</span> : null}</div>
    <Card className={cn("overflow-hidden p-0", tone === "danger" && "border-destructive/30", tone === "success" && "border-success/30")}>
      <Table className="min-w-[640px] table-fixed">
        <colgroup><col className="w-[40%]" /><col className="w-[16%]" /><col className="w-[16%]" /><col className="w-[14%]" /><col className="w-[14%]" /></colgroup>
        <TableHeader><TableRow className="hover:bg-transparent"><TableHead className={head}>Test</TableHead><TableHead className={head}>Strategy</TableHead><TableHead className={head}>Target</TableHead><TableHead className={head}>Before</TableHead><TableHead className={head}>After</TableHead></TableRow></TableHeader>
        <TableBody>{changes.map(change => <TableRow key={change.key}>
          <TableCell className={cn(wrap, "align-top font-mono text-xs")}>{change.test}</TableCell>
          <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}>{change.strategy}</TableCell>
          <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}>{change.target || "none"}</TableCell>
          <TableCell className="align-top"><VerdictBadge verdict={change.from} kind={kind} /></TableCell>
          <TableCell className="align-top"><VerdictBadge verdict={change.to} kind={kind} /></TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </Card>
  </section>;
}
