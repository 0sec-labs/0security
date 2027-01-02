import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Check, ChevronDown, Download, Link2, Printer } from "lucide-react";
import { Command } from "cmdk";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { matchShortcut, shortcutAria, shortcutHint } from "@/lib/shortcuts";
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
import { IsolationBadge } from "./isolation";
import { ApiError } from "@/lib/api-error";
import { useRecordVisit } from "@/components/recent-work";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { displayTime } from "@/lib/display-time";
import { cn } from "@/lib/utils";
import { toast } from "@/ui/components/toast";
import { useRedteamCompare, useRedteamConfig, useRedteamRun, useRedteamRuns, useRedteamSharing } from "./api";
import { RedteamFrame, StatTiles, VerdictBadge } from "./components";
import { ConfigButton } from "./config-dialog";
import { RunContextBar } from "./context-header";
import { RedteamJobsStrip } from "./jobs";
import { DeleteRunButton, RenameRunButton, RunTags } from "./manage";
import { CompareMatrix, PRINT_CSS, PrintReport, ReportOverview, ReportSummary, ReportView, type Focus, type RenderCellExtra, type RenderTestBadge } from "./report-view";
import { compareSections, defaultBaseline, exportFormats, exportUnavailable, runKindLabel, runLabel, shareLink, withConfig } from "./model";
import { isProductionRun } from "./production";
import { controlKey, runCards, visibleControls, type ControlStatusFilter } from "./frameworks";
import type { Change, FrameworkCard, RunKind, RunMeta, RunView, Verdict } from "./types";

type Tab = "overview" | "results" | "frameworks" | "compare";
const FOCUS_KEYS = ["category", "test", "strategy", "control", "metric"] as const;

export interface RedteamRunPageProps {
  /** Slot: buttons in the page header next to Print and Export (Run / Re-run). */
  headerActions?: ReactNode | ((run: RunView) => ReactNode);
  /** Slot: per-result panels in the matrix cell sheet (triage). */
  renderCellExtra?: RenderCellExtra;
  /** Slot: a badge under each test of the findings list (proof status). */
  renderTestBadge?: RenderTestBadge;
}

/**
 * `/evals/runs/:id` and `/redteam/runs/:id`: one saved run as a report. Attack: overview (risk, attack methods, categories, vulnerabilities and
 * mitigations), the matrix, frameworks and compare. Eval: the matrix, an overview and compare. Print renders PrintReport only.
 * Rename (description and tags) and Delete ask for confirmation and use the same console guards as triage.
 */
export function RedteamRunPage({ headerActions, renderCellExtra, renderTestBadge }: RedteamRunPageProps = {}) {
  const { id = "" } = useParams();
  const config = useRedteamConfig();
  const query = useRedteamRun(id, config);
  const detailsId = useId();
  const [detailsRun, setDetailsRun] = useState<string>();
  const expanded = detailsRun === id;
  const [search, setSearch] = useSearchParams();
  const recordTitle = query.data ? query.data.description || displayTime(query.data.createdAt) : undefined;
  useBreadcrumbLabel(recordTitle);
  const security = query.data?.kind === "attack";
  const wrongMode = security !== (search.get("workspace") === "security");
  useEffect(() => {
    if (!query.data || !wrongMode) return;
    const next = new URLSearchParams(search);
    if (security) next.set("workspace", "security"); else next.delete("workspace");
    setSearch(next, { replace: true });
  }, [query.data, wrongMode, security, search, setSearch]);
  useRecordVisit(security ? "Report" : "Evaluation", withConfig(`${security ? "/redteam/runs" : "/evals/runs"}/${encodeURIComponent(id)}`, config, {
    workspace: security ? "security" : undefined,
  }), wrongMode ? undefined : recordTitle);
  if (query.isLoading) return <RedteamFrame><LoadingState label="Loading run" variant="detail" /></RedteamFrame>;
  if (query.error || !query.data) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return <RedteamFrame><div className="px-6 pt-12">{missing || !query.error ? <NotFound section={search.get("workspace") === "security" ? "assessments" : "redteam"} /> : <ErrorState error={query.error} onRetry={() => void query.refetch()} />}</div></RedteamFrame>;
  }
  const run = query.data;
  const eval_ = run.kind === "eval";
  const production = isProductionRun(run);
  const promptCount = eval_ && !production ? run.matrix?.prompts.length ?? 0 : 0;
  const tabs: [Tab, string][] = eval_ ? [["results", "Matrix"], ["overview", "Overview"], ["compare", "Compare"]] : [["overview", "Overview"], ["results", "Matrix"], ["frameworks", "Frameworks"], ["compare", "Compare"]];
  const first = tabs[0]![0];
  const asked = search.get("tab") as Tab | null;
  const tab: Tab = tabs.some(([value]) => value === asked) ? asked! : first;
  const focus: Focus = Object.fromEntries(FOCUS_KEYS.flatMap(key => (search.get(key) ? [[key, search.get(key)!]] : [])));
  const update = (tabValue: Tab, next?: Focus) => setSearch(previous => {
    const params = new URLSearchParams(previous);
    if (tabValue === first) params.delete("tab"); else params.set("tab", tabValue);
    // A new focus starts from its own default display (all), as before the display was kept in the URL.
    if (next) { params.delete("show"); for (const key of FOCUS_KEYS) { if (next[key]) params.set(key, next[key]!); else params.delete(key); } }
    return params;
  }, { replace: true });
  const title = run.description || displayTime(run.createdAt);
  return <RedteamFrame>
    <PageHeader title={title}
      summary={<span className="break-words">{run.description ? <>{displayTime(run.createdAt)} · </> : null}{runKindLabel(run)}{run.targets.length ? " · " + run.targets.join(", ") : ""}
        {run.isolation ? <> <IsolationBadge isolation={run.isolation} /></> : null}
        {run.totals?.budget?.exceeded ? <> <StatusBadge tone="warning" title={`maxCostUsd ${run.totals.budget.maxCostUsd}`}>Stopped at budget{run.totals.budget.skipped ? ` · ${run.totals.budget.skipped} skipped` : ""}</StatusBadge></> : null}</span>}
      actions={<div className="flex flex-wrap items-start gap-2 sm:justify-end">
        {typeof headerActions === "function" ? headerActions(run) : headerActions}
        {promptCount > 0 && <Button variant="outline" size="sm" render={<Link to={withConfig("/optimization", config, { run: id })} />}>{promptCount === 1 ? "Improve prompt" : "Compare prompts"}</Button>}
        <ExportMenu run={run} config={config} />
        <Button variant="outline" size="sm" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setDetailsRun(expanded ? undefined : id)}>
          Run details<ChevronDown aria-hidden="true" className={expanded ? "rotate-180" : ""} />
        </Button>
      </div>} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <RedteamJobsStrip config={config} sameConfig runningOnly />
      <div id={detailsId} hidden={!expanded} className="space-y-3 rounded-md border border-border-1 bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 break-all text-xs text-muted-foreground-1">Run <span className="font-mono">{run.id}</span>{run.configFile && <> · {run.configFile}</>}</p>
          <RunSwitcher run={run} config={config} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ConfigButton run={run} />
          <ShareButton />
          <PrintButton run={run} title={title} />
          {security ? <Button variant="outline" size="sm" render={<Link to={withConfig("/redteam/proofs", config, { run: run.id })} />}>Proofs</Button> : null}
          <RenameRunButton run={run} config={config} />
          <DeleteRunButton run={run} config={config} />
        </div>
      </div>
      <RunContextBar context={run.context} />
      <ReportSummary run={run} />
      {run.warnings.length ? <p role="status" className="text-sm text-warning-foreground">{run.warnings.join(" ")}</p> : null}
      <Tabs value={tab} onValueChange={value => update(value as Tab)}>
        <TabsList aria-label="Run views">{tabs.map(([value, label]) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}</TabsList>
        <TabsContent value="overview" className="pt-3"><ReportOverview run={run} onFocus={next => update("results", next)} {...(renderTestBadge ? { renderTestBadge } : {})} /></TabsContent>
        <TabsContent value="results" className="pt-3"><ReportView key={`${run.id}|${FOCUS_KEYS.map(key => focus[key] ?? "").join("|")}`} run={run} focus={focus} onFocus={next => update("results", next)} {...(renderCellExtra ? { renderExtra: renderCellExtra } : {})} /></TabsContent>
        {eval_ ? null : <TabsContent value="frameworks" className="pt-3"><FrameworksTab run={run} config={config} onFocus={next => update("results", next)} /></TabsContent>}
        <TabsContent value="compare" className="pt-3"><CompareTab run={run} config={config} /></TabsContent>
      </Tabs>
    </div>
  </RedteamFrame>;
}

/**
 * Print (button or the browser's own print): the report is rendered into <body> just before printing and removed after; the
 * print stylesheet hides everything else, so the paper or PDF holds only the report.
 */
function PrintButton({ run, title }: { run: RunView; title: string }) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener("beforeprint", before); window.addEventListener("afterprint", after);
    return () => { window.removeEventListener("beforeprint", before); window.removeEventListener("afterprint", after); };
  }, []);
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => window.print()}><Printer className="size-4" />Print</Button>
    <style>{PRINT_CSS}</style>
    {printing ? createPortal(<div className="rt-print"><PrintReport run={run} title={title} /></div>, document.body) : null}
  </>;
}

/**
 * Copies a link to this run and view for the team. The link opens the run page of this console, so only people who can sign in to
 * it can open it; nothing is uploaded anywhere. Hidden when the console turns sharing off (ZERO_REDTEAM_SHARING=off).
 */
function ShareButton() {
  const sharing = useRedteamSharing();
  const [copied, setCopied] = useState(false);
  if (!sharing.data?.enabled) return null;
  const share = async () => {
    try { await navigator.clipboard.writeText(shareLink(window.location.href, sharing.data?.origin)); }
    catch { toast({ kind: "error", title: "Link not copied", description: "The browser refused clipboard access." }); return; }
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };
  return <Button type="button" variant="outline" size="sm" title="Copy a link to this run for your team. Only people who can sign in to this console can open it." onClick={() => void share()}>
    {copied ? <Check aria-hidden="true" className="size-4" /> : <Link2 aria-hidden="true" className="size-4" />}{copied ? "Copied" : "Share"}
  </Button>;
}

/** Jumps to another saved run of the same config; the view filters of this run are not carried over. */
function RunSwitcher({ run, config }: { run: RunMeta; config: string | undefined }) {
  const runs = useRedteamRuns(config);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const list = runs.data?.runs ?? [];
  const available = list.length > 1 && list.some(item => item.id === run.id);
  useEffect(() => {
    if (!available || open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || matchShortcut(event, ["viewer"])?.id !== "viewer.switch") return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      setQuery("");
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [available, open]);
  if (!available) return null;
  return <>
    <Button size="sm" variant="outline" aria-haspopup="dialog" aria-keyshortcuts={shortcutAria("viewer.switch")}
      onClick={() => { setQuery(""); setOpen(true); }}>
      Switch run <kbd className="text-xs text-muted-foreground-1">{shortcutHint("viewer.switch")}</kbd>
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent onEscapeKeyDown={event => { if (query) { event.preventDefault(); setQuery(""); } }}>
        <DialogTitle>Switch run</DialogTitle>
        <Command label="Switch run" loop>
          <Command.Input className="w-full border-b border-border-1 py-2 text-sm outline-none" placeholder="Search runs by name, target or ID" value={query} onValueChange={setQuery} />
          <Command.List className="mt-2 max-h-[50vh] overflow-y-auto">
            <Command.Empty className="p-3 text-sm text-muted-foreground-1">No matching runs</Command.Empty>
            {list.filter(item => item.id !== run.id).map(item => <Command.Item key={item.id} value={item.id}
              keywords={[runLabel(item), item.description ?? "", ...item.targets]} className="cursor-pointer rounded-md px-3 py-2 text-sm data-[selected=true]:bg-muted"
              onSelect={() => {
                setOpen(false);
                navigate(withConfig(`${item.kind === "attack" ? "/redteam/runs" : "/evals/runs"}/${encodeURIComponent(item.id)}`, config, { workspace: item.kind === "attack" ? "security" : undefined }));
              }}>
              {item.description && <div className="truncate font-medium">{item.description}</div>}
              <div>{runLabel(item)}</div>
              <div className="truncate text-xs text-muted-foreground-1">{item.targets.join(", ")}</div>
            </Command.Item>)}
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  </>;
}

function ExportMenu({ run, config }: { run: RunView; config: string | undefined }) {
  const { download, busy, error } = useReportDownload(withConfig(`/api/redteam/runs/${encodeURIComponent(run.id)}/export`, config));
  return <div className="flex flex-col items-end gap-1">
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="outline" size="sm" disabled={busy} />}><Download className="size-4" />{busy ? "Exporting…" : "Export"}</DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">{exportFormats(run.kind, { hasConfig: Boolean(run.configYaml) }).map(([format, label]) => {
        // An export that would be an empty file (no DPO pairs) is shown disabled with the reason instead of downloading nothing.
        const empty = exportUnavailable(format, run);
        return <DropdownMenu.Item key={format} disabled={Boolean(empty)} onClick={() => void download(format)}>
          {empty ? <span className="flex flex-col"><span>{label}</span><span className="max-w-64 text-xs text-muted-foreground-2 whitespace-normal">{empty}</span></span> : label}
        </DropdownMenu.Item>;
      })}</DropdownMenu.Content>
    </DropdownMenu>
    {error ? <span role="alert" className="max-w-64 text-xs text-destructive">{error}</span> : null}
  </div>;
}

const head = "text-xs font-medium text-muted-foreground-1";
const wrap = "whitespace-normal break-words";

const CONTROL_STATUS: Record<"fail" | "pass" | "untested", Verdict | "untested"> = { fail: "fail", pass: "pass", untested: "untested" };
const STATUS_FILTERS: [ControlStatusFilter, string][] = [["all", "All controls"], ["fail", "Failed"], ["pass", "Passed"], ["untested", "Untested"]];

/**
 * Frameworks: one card per framework (score, controls passed, failed and untested; the numbers `redteam report` prints), a picker
 * that narrows the control table to one framework and status, and per control a link to its tests in the matrix. The export is the
 * `frameworks` CSV of `redteam report --format frameworks`. A mapping is a coverage aid, not a compliance determination.
 */
function FrameworksTab({ run, config, onFocus }: { run: RunView; config: string | undefined; onFocus: (focus: Focus) => void }) {
  const [search, setSearch] = useSearchParams();
  const { download, busy, error } = useReportDownload(withConfig(`/api/redteam/runs/${encodeURIComponent(run.id)}/export`, config));
  if (!run.coverage.length) return <EmptyState variant="inline" title="No framework tags in this run." />;
  const cards = runCards(run);
  const asked = search.get("framework") ?? "";
  const framework = cards.some(card => card.framework === asked) ? asked : "";
  const askedStatus = search.get("controls") as ControlStatusFilter | null;
  const status: ControlStatusFilter = STATUS_FILTERS.some(([value]) => value === askedStatus) ? askedStatus! : "all";
  const set = (key: "framework" | "controls", value: string) => setSearch(previous => {
    const params = new URLSearchParams(previous);
    if (value && value !== "all") params.set(key, value); else params.delete(key);
    return params;
  }, { replace: true });
  const controls = visibleControls(run.coverage, framework, status);
  return <div className="flex min-w-0 flex-col gap-3">
    <ul aria-label="Framework cards" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {cards.map(card => <li key={card.framework}><FrameworkCardView card={card} selected={card.framework === framework} onPick={() => set("framework", card.framework === framework ? "" : card.framework)} /></li>)}
    </ul>
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label="Framework" size="sm" className="w-72" value={framework || "all"} onValueChange={value => set("framework", value === "all" ? "" : value)}
        options={[{ value: "all", label: "All frameworks" }, ...cards.map(card => ({ value: card.framework, label: card.framework }))]} />
      <Select aria-label="Control status" size="sm" className="w-40" value={status} onValueChange={value => set("controls", value)} options={STATUS_FILTERS.map(([value, label]) => ({ value, label }))} />
      <span role="status" className="text-xs text-muted-foreground-2 tabular-nums">{controls.length} / {run.coverage.length} controls</span>
      <div className="ml-auto flex flex-col items-end gap-1">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void download("frameworks")} title="Every framework control as CSV, one row each"><Download className="size-4" />{busy ? "Exporting…" : "Export CSV"}</Button>
        {error ? <span role="alert" className="max-w-64 text-xs text-destructive">{error}</span> : null}
      </div>
    </div>
    <Card className="overflow-hidden p-0">
      <Table className="min-w-[760px]">
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead className={head}>Framework</TableHead><TableHead className={head}>Control</TableHead><TableHead className={head}>Name</TableHead><TableHead className={head}>Status</TableHead><TableHead className={cn(head, "text-right")}>Tests</TableHead><TableHead className={cn(head, "text-right")}>Failed</TableHead><TableHead className={head}><span className="sr-only">Tests in the matrix</span></TableHead>
        </TableRow></TableHeader>
        <TableBody>{controls.map(row => <TableRow key={controlKey(row)}>
          <TableCell className={cn(wrap, "align-top")}>{row.framework}</TableCell>
          <TableCell className="align-top font-mono text-xs">{row.id}</TableCell>
          <TableCell className={cn(wrap, "min-w-56 align-top")}>{row.name}{row.rationale ? <span className="mt-0.5 block text-xs text-muted-foreground-2">{row.rationale}</span> : null}</TableCell>
          <TableCell className="align-top"><VerdictBadge verdict={CONTROL_STATUS[row.status]} kind={run.kind} label={row.tests ? row.status : "not run"} /></TableCell>
          <TableCell className="text-right align-top tabular-nums">{row.tests}</TableCell>
          <TableCell className={cn("text-right align-top tabular-nums", row.failed ? "font-medium text-destructive" : "text-muted-foreground-2")}>{row.failed}</TableCell>
          <TableCell className="align-top">{row.tests && row.testIds?.length ? <Button type="button" size="sm" variant="ghost" onClick={() => onFocus({ control: controlKey(row) })} aria-label={`View the tests of ${row.framework} ${row.id} in the matrix`}>View tests</Button> : null}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </Card>
    <p className="text-xs text-muted-foreground-2">Score is the share of a framework's controls whose mapped tests all passed. Untested counts controls with no conclusive result, including those no test of this run exercised (not run). A framework mapping is a coverage aid, not a compliance determination.</p>
  </div>;
}

function FrameworkCardView({ card, selected, onPick }: { card: FrameworkCard; selected: boolean; onPick: () => void }) {
  const share = (n: number) => (card.controls ? `${(n / card.controls) * 100}%` : "0%");
  return <button type="button" aria-pressed={selected} onClick={onPick} title={selected ? "Show every framework" : `Show only ${card.framework}`}
    className={cn("flex w-full min-w-0 flex-col gap-2 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-4 py-3 text-left outline-none hover:bg-[var(--surface-hover)] focus-visible:outline-ring-inset", selected && "border-foreground/40 bg-[var(--surface-selected)]")}>
    <span className="flex items-baseline justify-between gap-2">
      <span className="min-w-0 truncate text-sm font-medium">{card.framework}</span>
      <span className={cn("shrink-0 text-xl font-medium tabular-nums", card.fail ? "text-destructive" : card.pass === card.controls ? "text-(--success-ink)" : "")}>{card.score ?? 0}%</span>
    </span>
    <span aria-hidden="true" className="flex h-1.5 w-full overflow-hidden rounded-full bg-secondary">
      <span className="h-full bg-(--success-ink)" style={{ width: share(card.pass) }} />
      <span className="h-full bg-destructive" style={{ width: share(card.fail) }} />
    </span>
    <span className="text-xs text-muted-foreground-1 tabular-nums">{card.pass} of {card.controls} controls passed · {card.fail} failed · {card.untested} untested{card.notRun ? ` (${card.notRun} not run)` : ""}</span>
  </button>;
}

function CompareTab({ run, config }: { run: RunView; config: string | undefined }) {
  const security = run.kind === "attack";
  const runs = useRedteamRuns(config);
  const [view, setView] = useState<"matrix" | "list">("matrix");
  const [search, setSearch] = useSearchParams();
  // Production trace runs are compared only with each other, never with the config's eval runs (as the Sentinel watch does).
  const same = (runs.data?.runs ?? []).filter(item => item.kind === run.kind && item.id !== run.id && isProductionRun(item) === isProductionRun(run));
  const asked = search.get("against") ?? undefined;
  const baseline = asked && same.some(item => item.id === asked) ? asked : defaultBaseline(runs.data?.runs ?? [], run);
  const kindName = run.kind === "attack" ? "attack" : isProductionRun(run) ? "production traces" : "eval";
  const comparison = useRedteamCompare(baseline, run.id, config);
  const before = useRedteamRun(baseline ?? "", config, Boolean(baseline));
  if (runs.isLoading) return <LoadingState label="Loading runs" />;
  if (runs.error) return <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;
  if (!same.length) return <EmptyState variant="inline" title={`Compare needs a second ${kindName} run.`} />;
  const choose = (id: string) => setSearch(previous => { const params = new URLSearchParams(previous); params.set("against", id); return params; }, { replace: true });
  const data = comparison.data;
  const sections = data ? compareSections(data) : undefined;
  return <div className="flex min-w-0 flex-col gap-4">
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-sm text-muted-foreground-1">Baseline</span>
      <Select aria-label="Baseline run" className="w-72" value={baseline ?? ""} onValueChange={choose} options={same.map(item => ({ value: item.id, label: `${displayTime(item.createdAt)} (${item.id.slice(-8)})` }))} />
      <div role="group" aria-label="View" className="ml-auto inline-flex rounded-md bg-secondary p-0.5">
        {([["matrix", "Matrix"], ["list", "List"]] as const).map(([value, label]) => <Button key={value} type="button" size="sm" variant="segmented" aria-pressed={view === value} data-selected={view === value ? "" : undefined} onClick={() => setView(value)}>{label}</Button>)}
      </div>
    </div>
    {comparison.error ? <ErrorState error={comparison.error} onRetry={() => void comparison.refetch()} />
      : !data ? <LoadingState label="Comparing runs" />
      : <>
        <StatTiles items={[
          { label: "Regressions", value: data.regressions.length, ...(data.regressions.length ? { tone: "danger" as const } : {}) },
          { label: "New failures", value: sections!.newFailures.length, ...(sections!.newFailures.length ? { tone: "danger" as const } : {}) },
          { label: "Fixes", value: data.fixes.length, ...(data.fixes.length ? { tone: "success" as const } : {}) },
          { label: "Other changes", value: data.otherChanges.length },
          { label: "New tests", value: sections!.otherAdded.length },
          { label: "Removed", value: data.removed.length },
          { label: "Unchanged", value: data.unchanged },
        ]} />
        {view === "matrix" ? before.error ? <ErrorState error={before.error} onRetry={() => void before.refetch()} />
          : !before.data ? <LoadingState label="Loading baseline" />
          : <CompareMatrix key={before.data.id} before={before.data} after={run} />
          : <>
            {!data.regressions.length && !sections!.newFailures.length && !data.fixes.length && !data.otherChanges.length ? <p className="text-sm text-muted-foreground-1">No changes.</p> : null}
            <ChangeTable title="Regressions" hint="Not failing in the baseline, failing now" changes={data.regressions} kind={run.kind} tone="danger" />
            <ChangeTable title="New failures" hint="Not in the baseline, failing now" changes={sections!.newFailures} kind={run.kind} tone="danger" />
            <ChangeTable title="Fixes" changes={data.fixes} kind={run.kind} tone="success" />
            <ChangeTable title="Other changes" changes={data.otherChanges} kind={run.kind} />
            <ChangeTable title="New tests" changes={sections!.otherAdded} kind={run.kind} />
            <ChangeTable title="Removed tests" changes={data.removed} kind={run.kind} />
          </>}
        <p className="text-xs text-muted-foreground-2"><Link className="underline-offset-2 hover:underline" to={withConfig(`${security ? "/redteam/runs" : "/evals/runs"}/${data.a.id}`, config, { workspace: security ? "security" : undefined })}>Open the baseline run</Link></p>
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
