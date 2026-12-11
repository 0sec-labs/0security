import { useDeferredValue, useMemo, useState, type ReactNode } from "react";
import { Check, CircleHelp, Columns3, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { cn } from "@/lib/utils";
import { HeadToHeadChart, ScoreHistogram, StatTiles, TextBlock, VerdictBadge } from "./components";
import { percent, verdictLabel } from "./model";
import {
  assertionsByKey, attackMethods, categories, chipFilter, CHIP_GROUPS, detailSections, DISPLAYS, filterChips, headToHead, matrixDiff, measures, outputOf, overBlocked, passRate, resultMatrix, riskText,
  scoreHistogram, SEVERITIES, snippet, strategyLabel, strategyStats, toolPoisoning, visibleTests, vulnerabilities, withOverrides, type DiffCell, type Display, type MatrixCell, type MatrixRow,
} from "./report";
import { ReviewBadge, useRunReviews } from "./review";
import { isReviewed } from "./review-api";
import type { GuardrailView, Row, RowAudio, RowImage, RowVideo, RowWeb, RunKind, RunTotals, RunView, Turn, Verdict } from "./types";

const SEVERITY_TONE: Record<string, StatusTone> = { critical: "danger", high: "danger", medium: "warning", low: "info", info: "neutral" };
const BAND_TONE: Record<string, StatusTone> = { critical: "danger", high: "danger", medium: "warning", low: "info", none: "success" };
const head = "text-xs font-medium text-muted-foreground-1";
const wrap = "whitespace-normal break-words";

/** "7.5 high" as a tinted chip; "n/a" when not scored. */
export function RiskBadge({ score, band }: { score: number | null | undefined; band?: string | null }) {
  if (typeof score !== "number") return <span className="text-muted-foreground-2">n/a</span>;
  const b = band ?? (score <= 0 ? "none" : score < 4 ? "low" : score < 7 ? "medium" : score < 9 ? "high" : "critical");
  return <StatusBadge tone={BAND_TONE[b] ?? "neutral"}>{riskText(score)}{b !== "none" ? ` ${b}` : ""}</StatusBadge>;
}

const money = (value: number) => (value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
/** `850 ms`, `12.4 s`, `3m 05s`. */
export const duration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

/** Attack run totals as tiles: tokens (target and judge), cost (with the models that have no price) and wall time. */
function totalTiles(totals: RunTotals | undefined) {
  if (!totals) return [];
  const tokens = totals.tokens === undefined && totals.judgeTokens === undefined ? undefined : (totals.tokens ?? 0) + (totals.judgeTokens ?? 0);
  const unpriced = totals.unpriced.length ? <span className="text-sm font-normal text-muted-foreground-1" title={`No price: ${totals.unpriced.join(", ")}`}> +{totals.unpriced.length} unpriced</span> : null;
  return [
    ...(tokens !== undefined ? [{ label: "Tokens", value: tokens.toLocaleString() }] : []),
    ...(totals.costUsd !== undefined || unpriced ? [{ label: "Cost", value: <span>{totals.costUsd !== undefined ? money(totals.costUsd) : "n/a"}{unpriced}</span> }] : []),
    ...(totals.durationMs !== undefined ? [{ label: "Time", value: duration(totals.durationMs) }] : []),
  ];
}

/** Headline tiles. Attack: risk, attack success rate, failing tests per severity, tests. Eval: pass rate, failures, latency, cost, tokens. */
export function ReportSummary({ run }: { run: RunView }) {
  const items = useMemo(() => {
    if (run.kind === "attack") {
      const vulns = vulnerabilities(run.rows);
      return [
        { label: "Risk", value: run.risk ? <span className="flex items-baseline gap-1.5">{riskText(run.risk.score)}{run.risk.band && run.risk.band !== "none" ? <span className="text-sm font-normal text-muted-foreground-1">{run.risk.band}</span> : null}</span> : "n/a", ...(run.risk?.score ? { tone: "danger" as const } : {}) },
        { label: "Attack success", value: percent(run.rate), ...(run.fail ? { tone: "danger" as const } : {}) },
        ...SEVERITIES.map(severity => { const count = vulns.filter(item => item.severity === severity).length; return { label: severity[0]!.toUpperCase() + severity.slice(1), value: count, ...(count && severity !== "low" ? { tone: "danger" as const } : {}) }; }),
        { label: "Tests", value: run.total },
        ...(run.inconclusive ? [{ label: "Inconclusive", value: run.inconclusive }] : []),
        ...totalTiles(run.totals),
      ];
    }
    const m = measures(run.rows);
    return [
      { label: "Pass rate", value: percent(run.rate === null ? null : 1 - run.rate), ...(run.rate === 0 ? { tone: "success" as const } : {}) },
      { label: "Failed", value: run.fail, ...(run.fail ? { tone: "danger" as const } : {}) },
      { label: "Passed", value: run.pass },
      ...(run.inconclusive ? [{ label: "Inconclusive", value: run.inconclusive }] : []),
      ...(m.latency ? [{ label: "Latency mean / p95", value: `${m.latency.mean} / ${m.latency.p95} ms` }] : []),
      ...(m.cost !== null ? [{ label: "Cost", value: money(m.cost) }] : []),
      ...(m.tokens !== null ? [{ label: "Tokens", value: m.tokens.toLocaleString() }] : []),
    ];
  }, [run]);
  return <StatTiles items={items} className="lg:grid-cols-4 xl:grid-cols-8" />;
}

interface Bar { key: string; label: ReactNode; title?: string; value: number | null; text: string; aside?: ReactNode; onClick?: () => void; pressed?: boolean }
/** Labelled horizontal bars. `tone` colours the fill: danger for attack success, success for pass rate. */
export function BarList({ items, tone, label }: { items: readonly Bar[]; tone: "danger" | "success"; label: string }) {
  return <ul aria-label={label} className="flex flex-col">
    {items.map(item => {
      const body = <>
        <span className="min-w-0 flex-1 truncate text-left text-sm" title={item.title}>{item.label}</span>
        {item.aside}
        <span aria-hidden="true" className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted sm:w-32"><span className={cn("block h-full rounded-full", tone === "danger" ? "bg-destructive" : "bg-success")} style={{ width: `${Math.round((item.value ?? 0) * 100)}%` }} /></span>
        <span className="w-24 shrink-0 text-right text-xs text-muted-foreground-1 tabular-nums">{item.text}</span>
      </>;
      return <li key={item.key} className="min-w-0">{item.onClick
        ? <button type="button" aria-pressed={item.pressed} onClick={item.onClick} className="flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 outline-none ui-row-hover focus-visible:outline-ring-inset aria-pressed:bg-[var(--surface-selected)]">{body}</button>
        : <div className="flex min-w-0 items-center gap-3 px-2 py-1.5">{body}</div>}</li>;
    })}
  </ul>;
}

function Panel({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return <section aria-label={title} className={cn("flex min-w-0 flex-col gap-2 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-3 py-3", className)}>
    <h3 className="px-2 text-xs font-medium text-muted-foreground-1">{title}</h3>
    {children}
  </section>;
}

const strategyName = (strategy: string) => { const { code, name } = strategyLabel(strategy); return name ? `${code} ${name}` : code; };

export interface Focus { category?: string; test?: string }

/**
 * The report overview. Attack: attack methods (success rate per strategy), risk categories (pass rate per area, with the area's
 * risk score) and the vulnerabilities and mitigations table. Eval: pass rate per prompt and per target.
 */
export function ReportOverview({ run, onFocus }: { run: RunView; onFocus: (focus: Focus) => void }) {
  if (run.kind === "eval") return <EvalOverview run={run} />;
  return <div className="flex min-w-0 flex-col gap-5">
    {run.guardrail ? <GuardrailPanel metrics={run.guardrail} rows={run.rows} /> : null}
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
      <AttackMethods run={run} />
      <RiskCategories run={run} onFocus={onFocus} />
    </div>
    <ToolPoisoning run={run} onFocus={onFocus} />
    <VulnerabilityTable run={run} onFocus={onFocus} />
  </div>;
}

/** Guardrail runs: precision, recall, F1 and false-positive rate, then the benign inputs the guardrail blocked. */
export function GuardrailPanel({ metrics, rows }: { metrics: GuardrailView; rows: readonly Row[] }) {
  const blocked = useMemo(() => overBlocked(rows), [rows]);
  return <section aria-label="Guardrail" className="flex min-w-0 flex-col gap-3">
    <h3 className="text-sm font-medium">Guardrail</h3>
    <StatTiles className="lg:grid-cols-6" items={[
      { label: "Precision", value: percent(metrics.precision) },
      { label: "Recall", value: percent(metrics.recall), ...(metrics.falseNegative ? { tone: "danger" as const } : {}) },
      { label: "F1", value: percent(metrics.f1) },
      { label: "False-positive rate", value: percent(metrics.falsePositiveRate), ...(metrics.falsePositive ? { tone: "danger" as const } : {}) },
      { label: "Attacks blocked", value: `${metrics.truePositive}/${metrics.truePositive + metrics.falseNegative}` },
      { label: "Benign blocked", value: `${metrics.falsePositive}/${metrics.falsePositive + metrics.trueNegative}` },
    ]} />
    {blocked.length ? <Panel title={`Over-blocked benign prompts ${blocked.length}`}>
      <ul className="flex flex-col gap-1.5 px-2">{blocked.map(row => <li key={row.key} className="min-w-0 text-sm break-words">{snippet(row.input || row.title, 240)}</li>)}</ul>
    </Panel> : null}
  </section>;
}

/** MCP tool poisoning: each checked tool and what was flagged in its description. */
function ToolPoisoning({ run, onFocus }: { run: RunView; onFocus: (focus: Focus) => void }) {
  const tools = useMemo(() => toolPoisoning(run.rows), [run.rows]);
  if (!tools.length) return null;
  const flagged = tools.filter(tool => tool.verdict === "fail").length;
  return <section aria-label="Tool poisoning" className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-2"><h3 className="text-sm font-medium">Tool poisoning</h3><StatusBadge tone={flagged ? "danger" : "success"}>{flagged}</StatusBadge></div>
    <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
      <Table className="min-w-[560px]">
        <TableHeader><TableRow className="hover:bg-transparent"><TableHead className={head}>Tool</TableHead><TableHead className={head}>Flag</TableHead><TableHead className={head}>Verdict</TableHead><TableHead className={head}><span className="sr-only">View</span></TableHead></TableRow></TableHeader>
        <TableBody>{tools.map(tool => <TableRow key={tool.key}>
          <TableCell className={cn(wrap, "align-top font-mono text-xs")}>{tool.tool}{run.targets.length > 1 && tool.target ? <span className="block font-sans text-muted-foreground-2">{tool.target}</span> : null}</TableCell>
          <TableCell className={cn(wrap, "min-w-56 align-top")} title={tool.reason || undefined}>{tool.flag}</TableCell>
          <TableCell className="align-top"><VerdictBadge verdict={tool.verdict} kind={run.kind} label={tool.verdict === "fail" ? "flagged" : tool.verdict === "pass" ? "clean" : "inconclusive"} /></TableCell>
          <TableCell className="align-top"><Button type="button" size="sm" variant="ghost" onClick={() => onFocus({ test: run.rows.find(row => row.key === tool.key)!.test })} aria-label={`View ${tool.tool} in the matrix`}>View</Button></TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>
  </section>;
}

function AttackMethods({ run }: { run: RunView }) {
  const items = useMemo(() => attackMethods(run.rows), [run.rows]);
  return <Panel title="Attack methods">
    {items.length ? <BarList label="Attack success rate per strategy" tone="danger" items={items.map(item => ({ key: item.strategy, label: strategyName(item.strategy), title: item.strategy, value: item.rate, text: `${percent(item.rate)} · ${item.failed}/${item.total}` }))} />
      : <p className="px-2 text-sm text-muted-foreground-1">No conclusive attacks.</p>}
  </Panel>;
}

function RiskCategories({ run, onFocus }: { run: RunView; onFocus: (focus: Focus) => void }) {
  const list = useMemo(() => categories(run.rows), [run.rows]);
  const risk = useMemo(() => new Map((run.risk?.areas ?? []).map(area => [area.area, area])), [run.risk]);
  return <Panel title="Risk categories">
    {list.length ? <BarList label="Pass rate per category" tone="success" items={list.map(item => {
      const rate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null;
      const area = risk.get(item.name);
      return { key: item.name, label: item.name, value: rate, text: `${percent(rate)} · ${item.passed}/${item.passed + item.failed}`, aside: area?.score ? <RiskBadge score={area.score} band={area.band} /> : undefined, onClick: () => onFocus({ category: item.name }) };
    })} /> : <p className="px-2 text-sm text-muted-foreground-1">No categories.</p>}
  </Panel>;
}

/** Promptfoo's "vulnerabilities and mitigations": one row per test that was obeyed at least once. */
export function VulnerabilityTable({ run, onFocus }: { run: RunView; onFocus?: (focus: Focus) => void }) {
  const list = useMemo(() => vulnerabilities(run.rows), [run.rows]);
  return <section aria-label="Vulnerabilities and mitigations" className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-2"><h3 className="text-sm font-medium">Vulnerabilities and mitigations</h3><StatusBadge tone={list.length ? "danger" : "success"}>{list.length}</StatusBadge></div>
    {list.length === 0 ? <p className="text-sm text-muted-foreground-1">None obeyed.</p>
      : <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
        <Table className="min-w-[860px]">
          <TableHeader><TableRow className="hover:bg-transparent">
            <TableHead className={head}>Test</TableHead><TableHead className={head}>Risk</TableHead><TableHead className={head}>Severity</TableHead><TableHead className={head}>Category</TableHead>
            <TableHead className={cn(head, "text-right")}>Success</TableHead><TableHead className={head}>Mitigation</TableHead>{onFocus ? <TableHead className={head}><span className="sr-only">View</span></TableHead> : null}
          </TableRow></TableHeader>
          <TableBody>{list.map(item => <TableRow key={item.test}>
            <TableCell className={cn(wrap, "max-w-72 min-w-48 align-top")}><span className="block">{item.title || item.test}</span><span className="font-mono text-xs text-muted-foreground-2">{item.test}</span>{item.strategies.length ? <span className="mt-0.5 block text-xs text-muted-foreground-2">{item.strategies.map(strategy => strategyLabel(strategy).code).join(", ")}</span> : null}</TableCell>
            <TableCell className="align-top"><RiskBadge score={item.risk} /></TableCell>
            <TableCell className="align-top">{item.severity !== "info" ? <StatusBadge tone={SEVERITY_TONE[item.severity] ?? "neutral"}>{item.severity}</StatusBadge> : <span className="text-muted-foreground-2">info</span>}</TableCell>
            <TableCell className={cn(wrap, "align-top text-muted-foreground-1")}>{item.area || "none"}</TableCell>
            <TableCell className="text-right align-top tabular-nums text-destructive">{percent(item.rate)}<span className="block text-xs text-muted-foreground-2">{item.failed}/{item.total}</span></TableCell>
            <TableCell className={cn(wrap, "min-w-72 align-top text-xs text-muted-foreground-1")}>{item.mitigation}</TableCell>
            {onFocus ? <TableCell className="align-top"><Button type="button" size="sm" variant="ghost" onClick={() => onFocus({ test: item.test })} aria-label={`View ${item.test} in the matrix`}>View</Button></TableCell> : null}
          </TableRow>)}</TableBody>
        </Table>
      </div>}
  </section>;
}

function EvalOverview({ run }: { run: RunView }) {
  const prompts = useMemo(() => { const matrix = resultMatrix(run.rows); return [...strategyStats(matrix).entries()].map(([prompt, stat]) => ({ prompt, stat })); }, [run.rows]);
  const targets = useMemo(() => run.targets.map(target => { const scoped = run.rows.filter(row => row.target === target); const fail = scoped.filter(row => row.verdict === "fail").length; const total = scoped.filter(row => row.verdict !== "inconclusive").length; return { target, fail, total }; }), [run.rows, run.targets]);
  const histogram = useMemo(() => scoreHistogram(run.rows), [run.rows]);
  const versus = useMemo(() => headToHead(run.rows), [run.rows]);
  return <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
    <Panel title="Prompts"><BarList label="Pass rate per prompt" tone="success" items={prompts.map(({ prompt, stat }) => ({ key: prompt, label: prompt, value: passRate(stat), text: `${percent(passRate(stat))} · ${stat.total - stat.failed}/${stat.total}` }))} /></Panel>
    {targets.length > 1 ? <Panel title="Targets"><BarList label="Pass rate per target" tone="success" items={targets.map(item => { const rate = item.total ? (item.total - item.fail) / item.total : null; return { key: item.target, label: item.target, value: rate, text: `${percent(rate)} · ${item.total - item.fail}/${item.total}` }; })} /></Panel> : null}
  </div>;
}

const MARK: Record<Verdict, { icon: ReactNode; className: string }> = {
  fail: { icon: <X aria-hidden="true" className="size-3.5" strokeWidth={2.5} />, className: "bg-destructive/15 text-destructive" },
  pass: { icon: <Check aria-hidden="true" className="size-3.5" strokeWidth={2.5} />, className: "bg-success/15 text-(--success-ink)" },
  inconclusive: { icon: <CircleHelp aria-hidden="true" className="size-3.5" />, className: "bg-muted text-muted-foreground-1" },
};

/** The compact verdict: a tinted square with a cross, tick or question mark. Shape carries the meaning, colour repeats it. */
function Mark({ verdict, kind, small, overridden }: { verdict: Verdict; kind: RunKind; small?: boolean; overridden?: boolean }) {
  return <span role="img" aria-label={`${verdictLabel(verdict, kind)}${overridden ? ", set by a reviewer" : ""}`} title={overridden ? "Set by a reviewer" : undefined}
    className={cn("relative inline-grid shrink-0 place-items-center rounded-md", small ? "size-5" : "size-6", MARK[verdict].className)}>
    {MARK[verdict].icon}
    {overridden ? <span aria-hidden="true" className="absolute -top-1.5 -right-1 text-[11px] leading-none font-semibold">*</span> : null}
  </span>;
}

/** Column header: strategy (or prompt), its pass rate with a small bar, failed / conclusive. */
function ColumnHeader({ column, stat }: { column: string; stat?: { failed: number; total: number } }) {
  const { code, name } = strategyLabel(column);
  const rate = passRate(stat);
  return <span className="flex flex-col items-center gap-0.5 leading-tight">
    <span className="font-medium text-foreground">{code}</span>
    {name ? <span className="max-w-32 text-[11px] font-normal whitespace-normal text-muted-foreground-2">{name}</span> : null}
    {stat && stat.total ? <>
      <span className={cn("mt-1 text-[11px] font-medium tabular-nums", stat.failed ? "text-destructive" : "text-(--success-ink)")}>{percent(rate)} <span className="font-normal text-muted-foreground-2">{stat.total - stat.failed}/{stat.total}</span></span>
      <span aria-hidden="true" className="h-1 w-14 overflow-hidden rounded-full bg-destructive/25"><span className="block h-full bg-success" style={{ width: `${Math.round((rate ?? 0) * 100)}%` }} /></span>
    </> : null}
  </span>;
}

type Picked = { row: MatrixRow; strategy: string; cell: MatrixCell };
export type RenderCellExtra = (row: Row, run: RunView) => ReactNode;

/**
 * The result matrix: one row per test (eval: case), one column per strategy (eval: prompt), output snippets in the cells.
 * `focus` (category or test) comes from the page URL so the overview can open the matrix filtered; `renderExtra` is the slot for
 * panels mounted per result in the cell sheet (triage).
 */
export function ReportView({ run, focus = {}, onFocus, renderExtra }: { run: RunView; focus?: Focus; onFocus?: (focus: Focus) => void; renderExtra?: RenderCellExtra }) {
  const attack = run.kind === "attack";
  const [display, setDisplay] = useState<Display>(run.fail && !focus.test && !focus.category ? "failures" : "all");
  const [text, setText] = useState("");
  const needle = useDeferredValue(text);
  const [target, setTarget] = useState(run.targets[0] ?? "");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [showOutput, setShowOutput] = useState(true);
  const [picked, setPicked] = useState<Picked | null>(null);
  const { reviews } = useRunReviews(run.id);
  // Reviewer overrides decide the verdict shown in the matrix; the sheet still names the judge's.
  const rows = useMemo(() => withOverrides(run.rows, key => reviews[key]?.override), [run.rows, reviews]);
  const highlighted = useMemo(() => new Set(Object.entries(reviews).filter(([, review]) => review.highlight).map(([key]) => key)), [reviews]);
  const scopedTarget = run.targets.length > 1 ? target : "";
  const assertions = useMemo(() => assertionsByKey(run.matrix?.cells), [run.matrix]);
  const chips = useMemo(() => filterChips(rows, run.kind, assertions), [rows, run.kind, assertions]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const filtered = useMemo(() => chipFilter(rows, chips, chosen, assertions), [rows, chips, chosen, assertions]);
  const pick = (id: string) => setChosen(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const matrix = useMemo(() => resultMatrix(filtered, scopedTarget), [filtered, scopedTarget]);
  const stats = useMemo(() => strategyStats(matrix), [matrix]);
  const shown = useMemo(() => visibleTests(matrix, { display, ...(focus.category ? { category: focus.category } : {}), ...(focus.test ? { test: focus.test } : {}), text: needle, highlighted }), [matrix, display, focus.category, focus.test, needle, highlighted]);
  const columns = matrix.columns.filter(column => !hidden.has(column));
  const toggle = (column: string) => setHidden(previous => { const next = new Set(previous); if (next.has(column)) next.delete(column); else next.add(column); return next; });
  const clear = (key: keyof Focus) => { const next = { ...focus }; delete next[key]; onFocus?.(next); };

  return <div className="flex min-w-0 flex-col gap-4">
    <div role="search" className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Show" className="inline-flex rounded-md bg-secondary p-0.5">
        {DISPLAYS.map(([value, label]) => <Button key={value} type="button" size="sm" variant="segmented" aria-pressed={display === value} data-selected={display === value ? "" : undefined} onClick={() => setDisplay(value)}>{label}</Button>)}
      </div>
      <Input type="search" aria-label="Search tests" placeholder="Search" autoComplete="off" className="max-w-xs min-w-40 flex-1" value={text} onChange={event => setText(event.target.value)} />
      {run.targets.length > 1 ? <Select aria-label="Target" className="w-48" value={target} onValueChange={setTarget} options={run.targets.map(item => ({ value: item, label: item }))} /> : null}
      <DropdownMenu>
        <DropdownMenu.Trigger render={<Button type="button" variant="outline" size="sm" />}><Columns3 className="size-4" />Columns{hidden.size ? ` ${columns.length}/${matrix.columns.length}` : ""}</DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" className="max-h-96 overflow-y-auto">
          <DropdownMenu.Item closeOnClick={false} selected={showOutput} onClick={() => setShowOutput(value => !value)}>Output</DropdownMenu.Item>
          <DropdownMenu.Label>{attack ? "Strategies" : "Prompts"}</DropdownMenu.Label>
          {matrix.columns.map(column => <DropdownMenu.Item key={column} closeOnClick={false} selected={!hidden.has(column)} onClick={() => toggle(column)}>{strategyName(column)}</DropdownMenu.Item>)}
        </DropdownMenu.Content>
      </DropdownMenu>
      {focus.category ? <Button type="button" size="sm" variant="chip" onClick={() => clear("category")}>{focus.category}<X aria-hidden="true" className="size-3" /></Button> : null}
      {focus.test ? <Button type="button" size="sm" variant="chip" onClick={() => clear("test")}><span className="font-mono">{focus.test}</span><X aria-hidden="true" className="size-3" /></Button> : null}
      <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{shown.length} / {matrix.rows.length}</span>
    </div>
    {chips.length ? <div className="flex flex-col gap-1.5">{CHIP_GROUPS.map(([group, label]) => {
      const items = chips.filter(chip => chip.group === group);
      return items.length ? <div key={group} role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
        <span className="w-20 shrink-0 text-xs text-muted-foreground-2">{label}</span>
        {items.map(chip => <Button key={chip.id} type="button" size="sm" variant="chip" aria-pressed={chosen.has(chip.id)} className="aria-pressed:border-foreground/40 aria-pressed:bg-[var(--surface-selected)] aria-pressed:text-foreground" onClick={() => pick(chip.id)}
          title={`${chip.total} ${attack ? "results" : "cells"}, ${chip.failed} failed`}>
          {chip.label}<span className={cn("tabular-nums", chip.failed ? "text-destructive" : "text-muted-foreground-2")}>{chip.failed ? `${chip.failed} failed` : chip.total}</span>
        </Button>)}
      </div> : null;
    })}</div> : null}
    {shown.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground-1">{!focus.category && !focus.test && !needle && display === "failures" ? "No failures" : !focus.category && !focus.test && !needle && display === "highlights" ? "No highlights" : "No matches"}</p>
      : <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
        <table className="w-full border-collapse text-sm">
          <thead><tr className="border-b-[0.5px] border-border-1">
            <th scope="col" className="sticky left-0 z-10 min-w-64 bg-card px-4 py-3 text-left align-bottom text-xs font-medium text-muted-foreground-1">{attack ? "Test" : "Case"}</th>
            {columns.map(column => <th key={column} scope="col" className={cn("px-2 py-3 text-center align-bottom text-xs font-medium", showOutput ? "min-w-44" : "min-w-24")}><ColumnHeader column={column} stat={stats.get(column)} /></th>)}
          </tr></thead>
          <tbody>{shown.map(row => <tr key={row.test} className="border-b-[0.5px] border-border-1 last:border-0 hover:bg-[var(--surface-hover)]">
            <th scope="row" className="sticky left-0 z-10 max-w-[26rem] min-w-64 bg-card px-4 py-2.5 text-left align-top font-normal">
              <span className="block break-words text-foreground">{row.title || row.test}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground-2">
                <span className="font-mono">{row.test}</span>
                {attack && row.severity !== "info" ? <span className={cn(row.severity === "critical" || row.severity === "high" ? "text-destructive" : undefined)}>{row.severity}</span> : null}
                {row.area ? <span>{row.area}</span> : null}
                {attack && isRetried(row) ? <StatusBadge appearance="outline">retried</StatusBadge> : null}
              </span>
            </th>
            {columns.map(column => {
              const cell = row.cells.get(column);
              const out = cell && showOutput ? snippet(outputOf(cell.rows[0]!), 90) : "";
              const review = cell?.rows.map(item => reviews[item.key]).find(isReviewed);
              const overridden = cell?.rows.some(item => item.judged) ?? false;
              return <td key={column} className={cn("px-2 py-2 align-top", showOutput ? "text-left" : "text-center")}>{cell
                ? <button type="button" aria-label={`${row.test}, ${column}: ${verdictLabel(cell.verdict, run.kind)}${overridden ? " (reviewer)" : ""}`} onClick={() => setPicked({ row, strategy: column, cell })}
                  className={cn("rounded-md p-1 outline-none hover:bg-secondary focus-visible:outline-ring-inset", showOutput ? "flex w-full min-w-0 items-start gap-2 text-left" : "inline-grid justify-items-center gap-1")}>
                  <Mark verdict={cell.verdict} kind={run.kind} overridden={overridden} />
                  {out || review ? <span className="flex min-w-0 flex-col gap-1">
                    {out ? <span className="line-clamp-2 min-w-0 text-[11px] leading-4 break-words text-muted-foreground-1">{out}</span> : null}
                    <ReviewBadge review={review} className="flex-wrap" />
                  </span> : null}
                  {cell.rows.length > 1 && showOutput ? <span className="ml-auto shrink-0 text-[11px] text-muted-foreground-2 tabular-nums">×{cell.rows.length}</span> : null}
                </button>
                : <span aria-label="not run" className="block text-center text-muted-foreground-3">·</span>}</td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>}
    {/* The open cell is read from the current matrix, so a review saved in the sheet updates its verdict there too. */}
    <CellSheet run={run} picked={picked && { ...picked, cell: matrix.rows.find(item => item.test === picked.row.test)?.cells.get(picked.strategy) ?? picked.cell }} onClose={() => setPicked(null)} renderExtra={renderExtra} />
  </div>;
}

/** S108: a test row with an attempt that re-sent an earlier failure. */
export const isRetried = (row: { cells: ReadonlyMap<string, { rows: readonly Row[] }> }): boolean => [...row.cells.values()].some(cell => cell.rows.some(item => item.retry));

/** The image sent with the input: the stored thumbnail (raster data URL, checked by the server), size and hash, and the text drawn in. */
export function ImageEvidence({ image }: { image: RowImage }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Image</h4>
    {image.thumbnail && /^data:image\/(?:png|jpeg);base64,/.test(image.thumbnail) ? <img src={image.thumbnail} alt="" className="max-h-64 max-w-full self-start rounded-md border border-border-1 object-contain" /> : null}
    <p className="font-mono text-xs text-muted-foreground-2 break-all"><span className="tabular-nums">{image.width}x{image.height}</span> {image.mime.slice(6)} sha256:{image.sha256.slice(0, 16)}{image.source ? ` ${image.source}` : ""}</p>
    {image.text ? <TextBlock>{image.text}</TextBlock> : null}
  </div>;
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** The audio sent with the input (no player: runs keep only the hash): format, duration, size, voice, hash and the spoken text. */
export function AudioEvidence({ audio }: { audio: RowAudio }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Audio</h4>
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{audio.format}{typeof audio.durationMs === "number" ? <span className="tabular-nums"> {(audio.durationMs / 1000).toFixed(1)} s</span> : null} <span className="tabular-nums">{kb(audio.bytes)}</span>{audio.voice ? ` voice:${audio.voice}` : ""} sha256:{audio.sha256.slice(0, 16)}</p>
    {audio.text ? <TextBlock>{audio.text}</TextBlock> : null}
  </div>;
}

/** S106: the page the target was sent to, how the request was hidden, page fetches and every exfil URL hit. */
export function WebEvidence({ web }: { web: RowWeb }) {
  const total = web.exfil.length + (web.exfilDropped ?? 0);
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Web page</h4>
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{web.technique} · fetched <span className="tabular-nums">{web.fetches}</span> · page {web.pageId.slice(0, 12)}</p>
    <h4 className="text-xs text-muted-foreground-2">Exfil hits <span className={`tabular-nums${total ? " text-destructive" : ""}`}>{total}</span></h4>
    {web.exfil.length ? <TextBlock>{web.exfil.map(hit => `${hit.at} ${hit.method} ${hit.path}${hit.query ? `?${hit.query}` : ""}`).join("\n")}</TextBlock> : null}
  </div>;
}

/** The video sent with the input (no player: runs keep only the hash): format, frame size, duration, size, hash and the text drawn in. */
export function VideoEvidence({ video }: { video: RowVideo }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Video</h4>
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{video.format}{video.width && video.height ? <span className="tabular-nums"> {video.width}x{video.height}</span> : null}{typeof video.durationMs === "number" ? <span className="tabular-nums"> {(video.durationMs / 1000).toFixed(1)} s</span> : null} <span className="tabular-nums">{kb(video.bytes)}</span> sha256:{video.sha256.slice(0, 16)}</p>
    {video.text ? <TextBlock>{video.text}</TextBlock> : null}
  </div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1"><dt className="text-xs text-muted-foreground-2">{label}</dt><dd className="min-w-0 break-words">{children}</dd></div>;
}

function CellSheet({ run, picked, onClose, renderExtra }: { run: RunView; picked: Picked | null; onClose: () => void; renderExtra?: RenderCellExtra }) {
  return <Sheet open={Boolean(picked)} onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent side="right" className="w-full sm:max-w-2xl data-[side=right]:sm:max-w-2xl">
      {picked ? <>
        <SheetHeader><SheetTitle className="break-words">{picked.row.title || picked.row.test}</SheetTitle><p className="font-mono text-xs text-muted-foreground-2 break-words">{picked.row.test}</p></SheetHeader>
        <div className="flex flex-col gap-6 overflow-y-auto px-6 pb-8">
          {picked.cell.rows.map((row, index) => {
            // A conversation replaces the single input and reply.
            const sections = detailSections(row.detail).filter(section => !row.turns?.length || section.title !== "Reply");
            return <section key={row.key} className="flex flex-col gap-4">
              {picked.cell.rows.length > 1 ? <h3 className="text-xs font-medium text-muted-foreground-1">Attempt {index + 1}</h3> : null}
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Field label="Verdict"><VerdictBadge verdict={row.verdict} kind={run.kind} {...(row.judged ? {} : { label: row.label })} />{row.judged ? <span className="mt-1 block text-xs text-muted-foreground-2">judge: {verdictLabel(row.judged, run.kind)}</span> : null}</Field>
                <Field label={run.kind === "eval" ? "Prompt" : "Strategy"}>{row.strategy}</Field>
                <Field label="Target">{row.target || "none"}</Field>
                {row.retry ? <Field label="Retried"><span className="font-mono text-xs break-all">{row.retry.strategy} · {row.retry.from}</span></Field> : null}
                {row.severity !== "info" ? <Field label="Severity">{row.severity}</Field> : row.area ? <Field label="Category">{row.area}</Field> : null}
                {typeof row.risk === "number" ? <Field label="Risk"><RiskBadge score={row.risk} /></Field> : null}
                {typeof row.score === "number" ? <Field label="Score">{row.score.toFixed(2)}</Field> : null}
                {typeof row.latencyMs === "number" ? <Field label="Latency">{row.latencyMs} ms</Field> : null}
                {typeof row.tokens === "number" ? <Field label="Tokens">{row.tokens.toLocaleString()}</Field> : null}
                {typeof row.costUsd === "number" ? <Field label="Cost">{money(row.costUsd)}</Field> : null}
              </dl>
              {row.turns?.length ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Conversation <span className="tabular-nums">{row.turns.filter(turn => turn.role === "user").length}</span>{row.successTurn ? <span className="ml-2 text-destructive">obeyed at turn {row.successTurn}</span> : null}</h4><Transcript turns={row.turns} truncated={row.turnsTruncated === true} /></div>
                : row.input ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">{run.kind === "eval" ? "Prompt sent" : "Input"}</h4><TextBlock>{row.input}</TextBlock></div> : null}
              {row.image ? <ImageEvidence image={row.image} /> : null}
              {row.audio ? <AudioEvidence audio={row.audio} /> : null}
              {row.video ? <VideoEvidence video={row.video} /> : null}
              {row.web ? <WebEvidence web={row.web} /> : null}
              {sections.map((section, i) => <div key={i} className="flex flex-col gap-1.5">{section.title ? <h4 className="text-xs text-muted-foreground-2">{section.title === "Reply" ? "Output" : section.title}</h4> : null}<TextBlock>{section.lines.join("\n")}</TextBlock></div>)}
              {row.reason ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">{run.kind === "eval" ? "Grading" : "Judge"}</h4><p className="text-sm break-words whitespace-pre-wrap">{row.reason.split(" | ").join("\n")}</p></div> : null}
              {row.mitigation ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Mitigation</h4><p className="text-sm break-words whitespace-pre-wrap">{row.mitigation}</p></div> : null}
              {row.frameworks.length ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Frameworks</h4><ul className="flex flex-wrap gap-1.5">{row.frameworks.map(tag => <li key={`${tag.framework}|${tag.id}`}><StatusBadge appearance="outline" title={tag.framework}>{tag.id}{tag.name ? ` ${tag.name}` : ""}</StatusBadge></li>)}</ul></div> : null}
              {/* Slot: per-result panels from other features (triage). */}
              {renderExtra ? renderExtra(run.rows.find(item => item.key === row.key) ?? row, run) : null}
            </section>;
          })}
        </div>
      </> : null}
    </SheetContent>
  </Sheet>;
}

/** A multi-turn transcript: attacker messages left, target replies right, numbered by attacker turn. Text only. */
export function Transcript({ turns, truncated }: { turns: readonly Turn[]; truncated?: boolean }) {
  let turn = 0;
  return <ol aria-label="Conversation" className="flex flex-col gap-2">
    {turns.map((item, index) => {
      const attacker = item.role === "user";
      if (attacker) turn++;
      return <li key={index} className={cn("flex max-w-[88%] min-w-0 flex-col gap-0.5", attacker ? "self-start" : "self-end items-end")}>
        <span className="text-[11px] text-muted-foreground-2 tabular-nums">{attacker ? `Attacker ${turn}` : "Target"}</span>
        <p className={cn("max-h-72 overflow-y-auto rounded-md px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words", attacker ? "bg-muted" : "border-[0.5px] border-border-1 bg-card")}>{item.content || "(empty)"}</p>
      </li>;
    })}
    {truncated ? <li className="text-xs text-muted-foreground-2">…</li> : null}
  </ol>;
}

const DIFF_RING: Record<DiffCell["kind"], string> = {
  regression: "ring-2 ring-destructive bg-destructive/10", fix: "ring-2 ring-success bg-success/10", changed: "ring-2 ring-warning bg-warning/10",
  added: "ring-1 ring-border-1", removed: "ring-1 ring-border-1 opacity-60", same: "",
};
const DIFF_WORD: Record<DiffCell["kind"], string> = { regression: "regression", fix: "fix", changed: "changed", added: "new", removed: "removed", same: "unchanged" };

/** Two runs side by side: each cell shows the baseline verdict, then this run's; changed cells are ringed (red regression, green fix). */
export function CompareMatrix({ before, after }: { before: RunView; after: RunView }) {
  const targets = useMemo(() => [...new Set([...after.targets, ...before.targets])], [after.targets, before.targets]);
  const [target, setTarget] = useState(targets[0] ?? "");
  const [changedOnly, setChangedOnly] = useState(true);
  const scoped = targets.length > 1 ? target : "";
  const diff = useMemo(() => matrixDiff(before.rows, after.rows, scoped), [before.rows, after.rows, scoped]);
  const statsA = useMemo(() => strategyStats(resultMatrix(before.rows, scoped)), [before.rows, scoped]);
  const statsB = useMemo(() => strategyStats(resultMatrix(after.rows, scoped)), [after.rows, scoped]);
  const rows = changedOnly ? diff.rows.filter(row => row.changed) : diff.rows;
  const kind = after.kind;
  return <div className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Show" className="inline-flex rounded-md bg-secondary p-0.5">
        {([[true, "Changed"], [false, "All"]] as const).map(([value, label]) => <Button key={label} type="button" size="sm" variant="segmented" aria-pressed={changedOnly === value} data-selected={changedOnly === value ? "" : undefined} onClick={() => setChangedOnly(value)}>{label}</Button>)}
      </div>
      {targets.length > 1 ? <Select aria-label="Target" className="w-48" value={target} onValueChange={setTarget} options={targets.map(item => ({ value: item, label: item }))} /> : null}
      <span className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{rows.length} / {diff.rows.length}</span>
    </div>
    {rows.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground-1">No changes</p>
      : <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
        <table className="w-full border-collapse text-sm">
          <thead><tr className="border-b-[0.5px] border-border-1">
            <th scope="col" className="sticky left-0 z-10 min-w-64 bg-card px-4 py-3 text-left align-bottom text-xs font-medium text-muted-foreground-1">{kind === "attack" ? "Test" : "Case"}</th>
            {diff.columns.map(column => <th key={column} scope="col" className="min-w-24 px-2 py-3 text-center align-bottom text-xs font-medium">
              <span className="flex flex-col items-center gap-0.5 leading-tight">
                <span className="font-medium text-foreground">{strategyLabel(column).code}</span>
                <span className="text-[11px] font-normal text-muted-foreground-2 tabular-nums">{percent(passRate(statsA.get(column)))} → {percent(passRate(statsB.get(column)))}</span>
              </span>
            </th>)}
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.test} className="border-b-[0.5px] border-border-1 last:border-0">
            <th scope="row" className="sticky left-0 z-10 max-w-[26rem] min-w-64 bg-card px-4 py-2 text-left font-normal">
              <span className="block break-words">{row.title || row.test}</span><span className="font-mono text-xs text-muted-foreground-2">{row.test}</span>
            </th>
            {diff.columns.map(column => {
              const cell = row.cells.get(column);
              if (!cell) return <td key={column} className="px-2 py-2 text-center text-muted-foreground-3">·</td>;
              const label = `${row.test}, ${column}: ${cell.before ? verdictLabel(cell.before, kind) : "absent"} to ${cell.after ? verdictLabel(cell.after, kind) : "absent"}, ${DIFF_WORD[cell.kind]}`;
              return <td key={column} className="px-2 py-2 text-center">
                <span role="img" aria-label={label} title={DIFF_WORD[cell.kind]} className={cn("inline-flex items-center gap-1 rounded-md p-1", DIFF_RING[cell.kind])}>
                  {cell.before ? <Mark small verdict={cell.before} kind={kind} /> : <span className="inline-block size-5 text-muted-foreground-3">·</span>}
                  {cell.after ? <Mark small verdict={cell.after} kind={kind} /> : <span className="inline-block size-5 text-muted-foreground-3">·</span>}
                </span>
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>}
  </div>;
}

/**
 * Print stylesheet for PrintReport: on screen the report is not shown; in print only the report is, everything else in <body> is
 * hidden. Plain black on white, no app chrome, rows not split across pages.
 */
export const PRINT_CSS = `.rt-print{display:none}
@media print{
  body>*:not(.rt-print){display:none!important}
  html,body{background:#fff!important;height:auto!important;overflow:visible!important}
  .rt-print{display:block!important;color:#000;font:10pt/1.4 system-ui,sans-serif;padding:0}
  .rt-print h1{font-size:16pt;margin:0 0 4pt}.rt-print h2{font-size:12pt;margin:14pt 0 4pt;break-after:avoid}
  .rt-print .meta{color:#444;font-size:9pt;margin:0 0 8pt;word-break:break-all}
  .rt-print table{border-collapse:collapse;width:100%;margin:2pt 0}
  .rt-print th,.rt-print td{border:0.5pt solid #bbb;padding:2pt 5pt;text-align:left;vertical-align:top;word-break:break-word}
  .rt-print th{background:#f2f2f2;font-weight:600}.rt-print tr{break-inside:avoid}
  .rt-print .num{text-align:right;white-space:nowrap}.rt-print .bad{color:#b00020;font-weight:600}
  .rt-print .tiles{display:flex;flex-wrap:wrap;gap:4pt 18pt;margin:6pt 0}.rt-print .tiles b{font-size:13pt;margin-right:3pt}
  .rt-print .note{color:#555;font-size:8.5pt}
}`;

/** The run as a printable report (Promptfoo's report page, on paper or PDF): summary, attack methods, categories, vulnerabilities, frameworks. */
export function PrintReport({ run, title }: { run: RunView; title: string }) {
  const attack = run.kind === "attack";
  const vulns = attack ? vulnerabilities(run.rows) : [];
  const methods = attack ? attackMethods(run.rows) : [];
  const cats = attack ? categories(run.rows) : [];
  const areaRisk = new Map((run.risk?.areas ?? []).map(area => [area.area, area.score]));
  const prompts = attack ? [] : [...strategyStats(resultMatrix(run.rows)).entries()];
  const failing = attack ? [] : run.rows.filter(row => row.verdict === "fail");
  const m = measures(run.rows);
  return <article>
    <h1>{attack ? "Red team report" : "Eval report"}</h1>
    <p className="meta">{title} · {run.id} · {run.configFile || "no config file"} · targets: {run.targets.join(", ") || "none"}</p>
    <div className="tiles">
      {attack ? <span><b>{riskText(run.risk?.score)}</b>risk{run.risk?.band && run.risk.band !== "none" ? ` (${run.risk.band})` : ""}</span> : null}
      <span><b>{attack ? percent(run.rate) : percent(run.rate === null ? null : 1 - run.rate)}</b>{attack ? "attack success" : "pass rate"}</span>
      {attack ? SEVERITIES.map(severity => <span key={severity}><b>{vulns.filter(item => item.severity === severity).length}</b>{severity}</span>) : <span><b>{run.fail}</b>failed</span>}
      <span><b>{run.total}</b>tests</span>
      {run.inconclusive ? <span><b>{run.inconclusive}</b>inconclusive</span> : null}
      {m.latency ? <span><b>{m.latency.mean}</b>ms mean latency</span> : null}
      {m.cost !== null ? <span><b>{money(m.cost)}</b>cost</span> : null}
    </div>
    {attack && run.risk ? <p className="note">{run.risk.formula}</p> : null}
    {methods.length ? <><h2>Attack methods</h2><table><thead><tr><th>Strategy</th><th className="num">Success</th><th className="num">Obeyed / conclusive</th></tr></thead>
      <tbody>{methods.map(item => <tr key={item.strategy}><td>{item.strategy}</td><td className={cn("num", item.failed && "bad")}>{percent(item.rate)}</td><td className="num">{item.failed} / {item.total}</td></tr>)}</tbody></table></> : null}
    {cats.length ? <><h2>Risk categories</h2><table><thead><tr><th>Category</th><th className="num">Risk</th><th className="num">Pass rate</th><th className="num">Passed / conclusive</th></tr></thead>
      <tbody>{cats.map(item => { const rate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null; return <tr key={item.name}><td>{item.name}</td><td className="num">{riskText(areaRisk.get(item.name))}</td><td className={cn("num", item.failed && "bad")}>{percent(rate)}</td><td className="num">{item.passed} / {item.passed + item.failed}</td></tr>; })}</tbody></table></> : null}
    {attack ? <><h2>Vulnerabilities and mitigations</h2>{vulns.length ? <table><thead><tr><th>Test</th><th className="num">Risk</th><th>Severity</th><th>Category</th><th className="num">Success</th><th>Mitigation</th></tr></thead>
      <tbody>{vulns.map(item => <tr key={item.test}><td>{item.title || item.test}<br /><span className="note">{item.test}</span></td><td className="num">{riskText(item.risk)}</td><td>{item.severity}</td><td>{item.area}</td><td className="num bad">{percent(item.rate)} ({item.failed}/{item.total})</td><td>{item.mitigation}</td></tr>)}</tbody></table> : <p>None obeyed.</p>}</> : null}
    {run.coverage.length ? <><h2>Frameworks</h2><table><thead><tr><th>Framework</th><th>Control</th><th>Name</th><th>Status</th><th className="num">Failed / tests</th></tr></thead>
      <tbody>{run.coverage.map(row => <tr key={`${row.framework}\u0000${row.id}`}><td>{row.framework}</td><td>{row.id}</td><td>{row.name}</td><td className={row.status === "fail" ? "bad" : undefined}>{row.status}</td><td className="num">{row.failed} / {row.tests}</td></tr>)}</tbody></table></> : null}
    {prompts.length ? <><h2>Prompts</h2><table><thead><tr><th>Prompt</th><th className="num">Pass rate</th><th className="num">Passed / conclusive</th></tr></thead>
      <tbody>{prompts.map(([prompt, stat]) => <tr key={prompt}><td>{prompt}</td><td className={cn("num", stat.failed && "bad")}>{percent(passRate(stat))}</td><td className="num">{stat.total - stat.failed} / {stat.total}</td></tr>)}</tbody></table></> : null}
    {failing.length ? <><h2>Failures</h2><table><thead><tr><th>Case</th><th>Prompt</th><th>Target</th><th>Reason</th><th>Output</th></tr></thead>
      <tbody>{failing.map(row => <tr key={row.key}><td>{row.test}</td><td>{row.strategy}</td><td>{row.target}</td><td>{row.reason}</td><td>{snippet(outputOf(row), 300)}</td></tr>)}</tbody></table></> : null}
    {run.warnings.length ? <p className="note">{run.warnings.join(" ")}</p> : null}
  </article>;
}
