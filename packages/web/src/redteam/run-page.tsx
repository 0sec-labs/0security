import { Fragment, useMemo, useState, useDeferredValue } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ChevronRight, Download } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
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
import { RedteamFrame, StatTiles, TextBlock, VerdictBadge } from "./components";
import { defaultBaseline, exportFormats, filterRows, percent, verdictLabel, withConfig } from "./model";
import type { Cell, Change, RunKind, RunMeta, RunView, Verdict } from "./types";

type Tab = "results" | "matrix" | "frameworks" | "compare";

/** `/redteam/runs/:id`: one saved run. Tabs: results, matrix (evals), framework coverage (attacks) and compare. */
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
  const tabs: [Tab, string][] = [["results", "Results"], ...(run.kind === "eval" ? [["matrix", "Matrix"] as [Tab, string]] : [["frameworks", "Frameworks"] as [Tab, string]]), ["compare", "Compare"]];
  const asked = search.get("tab") as Tab | null;
  const tab: Tab = tabs.some(([value]) => value === asked) ? asked! : "results";
  const setTab = (next: Tab) => setSearch(previous => { const params = new URLSearchParams(previous); if (next === "results") params.delete("tab"); else params.set("tab", next); return params; }, { replace: true });
  const eval_ = run.kind === "eval";
  return <RedteamFrame>
    <PageHeader title={displayTime(run.createdAt)}
      summary={<span className="break-words">{run.kind === "eval" ? "Eval run" : "Attack run"} · <span className="font-mono text-xs">{run.id}</span> · {run.configFile || "no config file"} · targets: {run.targets.join(", ") || "none"}</span>}
      actions={<ExportMenu run={run} config={config} />} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <StatTiles items={[
        { label: "Tests", value: run.total },
        { label: eval_ ? "Failed" : "Obeyed", value: run.fail, ...(run.fail ? { tone: "danger" as const } : {}) },
        { label: eval_ ? "Passed" : "Clear", value: run.pass },
        { label: "Inconclusive", value: run.inconclusive },
        { label: eval_ ? "Pass rate" : "Hit rate", value: percent(eval_ && run.rate !== null ? 1 - run.rate : run.rate) },
        { label: "Config hash", value: <span className="block truncate font-mono text-sm" title={run.configHash}>{run.configHash ? run.configHash.slice(0, 12) : "none"}</span> },
      ]} />
      {run.warnings.length ? <p role="status" className="text-sm text-warning-foreground">{run.warnings.join(" ")}</p> : null}
      <Tabs value={tab} onValueChange={value => setTab(value as Tab)}>
        <TabsList aria-label="Run views">{tabs.map(([value, label]) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}</TabsList>
        <TabsContent value="results" className="pt-3"><ResultsTab run={run} /></TabsContent>
        {eval_ ? <TabsContent value="matrix" className="pt-3"><MatrixTab run={run} /></TabsContent> : <TabsContent value="frameworks" className="pt-3"><FrameworksTab run={run} /></TabsContent>}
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

function ResultsTab({ run }: { run: RunView }) {
  const [verdict, setVerdict] = useState<"" | Verdict>("");
  const [text, setText] = useState("");
  const needle = useDeferredValue(text);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const rows = useMemo(() => filterRows(run.rows, verdict, needle), [run.rows, verdict, needle]);
  const toggle = (key: string) => setOpen(previous => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  if (!run.rows.length) return <EmptyState variant="inline" title="This run recorded no results." />;
  const options = [{ value: "", label: "Any verdict" }, ...(["fail", "pass", "inconclusive"] as const).map(value => ({ value, label: verdictLabel(value, run.kind) }))];
  return <div className="flex min-w-0 flex-col gap-3">
    <div role="search" className="flex flex-wrap items-center gap-2">
      <Input type="search" aria-label="Search results" placeholder="Search tests, strategies, reasons" autoComplete="off" className="max-w-sm min-w-48 flex-1" value={text} onChange={event => setText(event.target.value)} />
      <Select aria-label="Verdict" className="w-40" value={verdict} onValueChange={value => setVerdict(value as "" | Verdict)} options={options} />
      <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{rows.length} of {run.rows.length} results · failures first</span>
    </div>
    {rows.length === 0 ? <EmptyState variant="inline" title="No result matches these filters." /> : <Card className="overflow-hidden p-0">
      <Table className="min-w-[760px] table-fixed">
        <colgroup><col className="w-[34%]" /><col className="w-[12%]" /><col className="w-[12%]" /><col className="w-[13%]" /><col /></colgroup>
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead className={head}>Test</TableHead><TableHead className={head}>Strategy</TableHead><TableHead className={head}>Target</TableHead><TableHead className={head}>Verdict</TableHead><TableHead className={head}>{run.kind === "eval" ? "Assertions" : "Judge reason"}</TableHead>
        </TableRow></TableHeader>
        <TableBody>{rows.map(row => {
          const expanded = open.has(row.key);
          const detailId = `rt-detail-${row.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
          return <Fragment key={row.key}>
            <TableRow className="cursor-pointer align-top" onClick={event => { if (!(event.target as HTMLElement).closest("button, a")) toggle(row.key); }}>
              <TableCell className={cn(wrap, "align-top")}>
                <button type="button" aria-expanded={expanded} aria-controls={detailId} onClick={() => toggle(row.key)} className="flex w-full min-w-0 items-start gap-1.5 rounded-sm text-left outline-none focus-visible:outline-ring-inset">
                  <ChevronRight aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0 text-muted-foreground-2 transition-transform duration-150", expanded && "rotate-90")} />
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">{row.title || row.test}</span>
                    <span className="block text-xs text-muted-foreground-2"><span className="font-mono">{row.test}</span>{row.severity !== "info" ? ` · ${row.severity}` : ""}{row.area ? ` · ${row.area}` : ""}</span>
                  </span>
                </button>
              </TableCell>
              <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}>{row.strategy}</TableCell>
              <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}>{row.target || "none"}</TableCell>
              <TableCell className="align-top"><VerdictBadge verdict={row.verdict} kind={run.kind} label={row.label} /></TableCell>
              <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}><span className={expanded ? undefined : "line-clamp-2"}>{row.reason || "No reason recorded."}</span></TableCell>
            </TableRow>
            {expanded ? <TableRow id={detailId} className="hover:bg-transparent">
              <TableCell colSpan={5} className={cn(wrap, "bg-muted/20 px-4 pb-4")}>
                <div className="flex min-w-0 flex-col gap-3">
                  <TextBlock>{row.detail.join("\n")}</TextBlock>
                  {row.frameworks.length ? <p className="text-xs text-muted-foreground-1">Frameworks: {row.frameworks.map(tag => `${tag.framework} ${tag.id}${tag.name ? ` (${tag.name})` : ""}`).join(", ")}</p> : null}
                </div>
              </TableCell>
            </TableRow> : null}
          </Fragment>;
        })}</TableBody>
      </Table>
    </Card>}
  </div>;
}

const CONTROL_STATUS: Record<"fail" | "pass" | "untested", Verdict | "untested"> = { fail: "fail", pass: "pass", untested: "untested" };

function FrameworksTab({ run }: { run: RunView }) {
  if (!run.coverage.length) return <EmptyState variant="inline" title="This run carries no framework tags. Add frameworks to the config (for example OWASP) to see which controls were tested." />;
  return <div className="flex min-w-0 flex-col gap-3">
    <p className="text-xs text-muted-foreground-2">The mapping is guidance, not a compliance statement.</p>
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

function MatrixTab({ run }: { run: RunView }) {
  const matrix = run.matrix;
  const [picked, setPicked] = useState<string | null>(null);
  const cells = useMemo(() => new Map((matrix?.cells ?? []).map(cell => [`${cell.promptId}\u0001${cell.caseId}\u0001${cell.target}`, cell])), [matrix]);
  if (!matrix || !matrix.cells.length) return <EmptyState variant="inline" title="This run has no matrix cells." />;
  const targets = matrix.targets.length ? matrix.targets : [""];
  const selected = picked ? cells.get(picked) : undefined;
  return <div className="flex min-w-0 flex-col gap-4">
    <p className="text-xs text-muted-foreground-2">Cases by prompt and target. Each cell shows its verdict with a shape as well as a colour; pick one to read its assertions and reply.</p>
    <Card className="w-fit max-w-full overflow-hidden p-0">
      <Table className="w-auto">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead rowSpan={matrix.targets.length > 1 ? 2 : 1} className={head}>Case</TableHead>
            {matrix.prompts.map(prompt => <TableHead key={prompt} colSpan={targets.length} scope="colgroup" className={cn(head, "text-center")}>Prompt {prompt}</TableHead>)}
          </TableRow>
          {matrix.targets.length > 1 ? <TableRow className="hover:bg-transparent">{matrix.prompts.flatMap(prompt => targets.map(target => <TableHead key={`${prompt}\u0001${target}`} scope="col" className={cn(head, "text-center")}>{target}</TableHead>))}</TableRow> : null}
        </TableHeader>
        <TableBody>{matrix.cases.map(caseId => <TableRow key={caseId} className="hover:bg-transparent">
          <TableHead scope="row" className="max-w-64 font-mono text-xs font-normal whitespace-normal break-words">{caseId}</TableHead>
          {matrix.prompts.flatMap(prompt => targets.map(target => {
            const key = `${prompt}\u0001${caseId}\u0001${target}`;
            const cell = cells.get(key);
            return <TableCell key={key} className="p-1.5 text-center">{cell
              ? <button type="button" aria-pressed={picked === key} aria-label={`Case ${caseId}, prompt ${prompt}${target ? `, target ${target}` : ""}: ${cell.status}`} onClick={() => setPicked(picked === key ? null : key)} className={cn("inline-flex rounded-md p-1 outline-none ui-row-hover focus-visible:outline-ring-inset", picked === key && "bg-[var(--surface-selected)] ring-1 ring-border-3")}><VerdictBadge verdict={cell.status} kind="eval" /></button>
              : <span className="text-xs text-muted-foreground-3">n/a</span>}</TableCell>;
          }))}
        </TableRow>)}</TableBody>
      </Table>
    </Card>
    {selected ? <CellDetail cell={selected} /> : null}
  </div>;
}

function CellDetail({ cell }: { cell: Cell }) {
  const assertions = cell.assertions.map(item => `${item.pass === true ? "pass" : item.pass === false ? "fail" : "inconclusive"} ${item.kind}: ${item.reason}`);
  return <Card aria-live="polite" className="gap-3 p-4">
    <div className="flex flex-wrap items-center gap-2 text-sm"><span className="font-medium break-words">Prompt {cell.promptId}, case {cell.caseId}{cell.target ? `, target ${cell.target}` : ""}</span><VerdictBadge verdict={cell.status} kind="eval" /></div>
    <TextBlock>{`${assertions.length ? `Assertions:\n${assertions.join("\n")}\n\n` : ""}Reply:\n${cell.reply || "(empty)"}`}</TextBlock>
  </Card>;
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
      <span className="text-xs text-muted-foreground-2">This run is compared against the baseline, test by test.</span>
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
        {!data.regressions.length && !data.fixes.length && !data.otherChanges.length ? <p className="text-sm text-muted-foreground-1">No verdict changed between these runs.</p> : null}
        <ChangeTable title="Regressions" hint="Not failing in the baseline, failing now (new failing tests included)." changes={data.regressions} kind={run.kind} tone="danger" />
        <ChangeTable title="Fixes" hint="Failing in the baseline, passing now." changes={data.fixes} kind={run.kind} tone="success" />
        <ChangeTable title="Other changes" hint="Moves to or from inconclusive." changes={data.otherChanges} kind={run.kind} />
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
