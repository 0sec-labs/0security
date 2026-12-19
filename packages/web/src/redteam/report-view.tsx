import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, CircleHelp, Columns3, Regex, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { ScrollArea } from "@/ui/components/scroll-area";
import { cn } from "@/lib/utils";
import { ScoreComparison } from "./score-comparison";
import { costCoverage, evalComparison } from "./eval-comparison";
import { StatTiles, TextBlock, VerdictBadge } from "./components";
import { percent, verdictLabel } from "./model";
import {
  assertionsByKey, attackMethods, metricTables, metricText, rowsWithMetric, categories, categoryStatus, cellByKey, heatGrid, heatKey, cellMeasures, chipFilter, chipsForTarget, CHIP_GROUPS, detailSections, differentTests, DISPLAYS, matrixDiff, measures, outputOf, overBlocked, passRate, resultMatrix, riskText,
  DEFAULT_CELL_SETTINGS, readViewState, searchMatcher, SEVERITIES, snippet, strategyLabel, strategyStats, suggestionForRow, toolPoisoning, visibleTests, vulnerabilities, withOverrides, writeViewState, type CellRef, type CellSettings, type DiffCell, type Display, type ViewState,
} from "./report";
import { useRedteamClip, useRedteamConfig } from "./api";
import { ReviewBadge, useRunReviews } from "./review";
import { MitigationField, RemediationPanel } from "./remediation";
import { TraceSection } from "./trace-timeline";
import { AttemptsEvidence, attemptSummary, attemptTotal, isolationText } from "./isolation";
import { applyFilters } from "./report-filter";
import { controlFor, rowsForControl } from "./frameworks";
import { FilterBuilder, FilterChipRow } from "./report-filter-view";
import { isReviewed } from "./review-api";
import { CellActions, CellOutput, CellSettingsButton, useCellSettings } from "./cell-settings";
import { PassThresholdButton, usePassThreshold, type PassThreshold } from "./threshold";
import type { GuardrailView, Row, RowAudio, RowImage, RowReplyAudio, RowVideo, RowWeb, RunKind, RunTotals, RunView, Turn, Verdict } from "./types";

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

const money = (value: number) => (value > 0 && value < 0.0001 ? "<$0.0001" : value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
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
        ...(run.isolation ? [{ label: "Isolation", value: isolationText(run.isolation) }] : []),
        ...(run.isolation?.mode === "sandbox" ? [{ label: "Caught by sandbox", value: attemptTotal(run.isolation), ...(attemptTotal(run.isolation) ? { tone: "danger" as const } : {}) }] : []),
      ];
    }
    const m = measures(run.rows);
    const costs = costCoverage(run.rows);
    return [
      { label: "Pass rate", value: percent(run.rate === null ? null : 1 - run.rate), ...(run.rate === 0 ? { tone: "success" as const } : {}) },
      { label: "Failed", value: run.fail, ...(run.fail ? { tone: "danger" as const } : {}) },
      { label: "Passed", value: run.pass },
      ...(run.inconclusive ? [{ label: "Inconclusive", value: run.inconclusive }] : []),
      ...(m.latency ? [{ label: "Latency mean / p95", value: `${m.latency.mean} / ${m.latency.p95} ms` }] : []),
      { label: costs.complete ? "Target cost · " + costs.source : "Cost coverage", value: costs.complete && m.cost !== null ? money(m.cost) : costs.priced + "/" + run.rows.length + " priced" },
      ...(m.tokens !== null ? [{ label: "Tokens", value: m.tokens.toLocaleString() }] : []),
    ];
  }, [run]);
  return <StatTiles items={items} className={run.kind === "eval" ? "sm:grid-cols-[repeat(auto-fit,minmax(155px,1fr))]" : items.length === 3 ? "grid-cols-3 gap-2 sm:gap-3 lg:grid-cols-3" : "lg:grid-cols-4 xl:grid-cols-8"} />;
}

interface Bar { key: string; label: ReactNode; title?: string; value: number | null; text: string; aside?: ReactNode; onClick?: () => void; pressed?: boolean; /** Overrides the list's tone for this bar. */ tone?: "danger" | "success" }
/** Labelled horizontal bars. `tone` colours the fill: danger for attack success, success for pass rate; a bar's own tone wins. */
export function BarList({ items, tone, label }: { items: readonly Bar[]; tone: "danger" | "success"; label: string }) {
  return <ul aria-label={label} className="flex flex-col">
    {items.map(item => {
      const body = <>
        <span className="min-w-0 flex-1 truncate text-left text-sm" title={item.title}>{item.label}</span>
        {item.aside}
        <span aria-hidden="true" className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted sm:w-32"><span className={cn("block h-full rounded-full", (item.tone ?? tone) === "danger" ? "bg-destructive" : "bg-success")} style={{ width: `${Math.round((item.value ?? 0) * 100)}%` }} /></span>
        <span className="w-24 shrink-0 text-right text-xs text-muted-foreground-1 tabular-nums">{item.text}</span>
      </>;
      return <li key={item.key} className="min-w-0">{item.onClick
        ? <button type="button" aria-pressed={item.pressed} onClick={item.onClick} className="flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 outline-none ui-row-hover focus-visible:outline-ring-inset aria-pressed:bg-[var(--surface-selected)]">{body}</button>
        : <div className="flex min-w-0 items-center gap-3 px-2 py-1.5">{body}</div>}</li>;
    })}
  </ul>;
}

function Panel({ title, children, className, actions }: { title: string; children: ReactNode; className?: string; actions?: ReactNode }) {
  return <section aria-label={title} className={cn("flex min-w-0 flex-col gap-2 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-3 py-3", className)}>
    {actions ? <div className="flex items-center justify-between gap-2"><h3 className="px-2 text-xs font-medium text-muted-foreground-1">{title}</h3>{actions}</div> : <h3 className="px-2 text-xs font-medium text-muted-foreground-1">{title}</h3>}
    {children}
  </section>;
}

const strategyName = (strategy: string) => { const { code, name } = strategyLabel(strategy); return name ? `${code} ${name}` : code; };

/**
 * A drill-down from another view: one category, test or strategy, a framework control (`controlKey`: its tests), or (evals)
 * the cells a named metric counts.
 */
export interface Focus { category?: string; test?: string; strategy?: string; control?: string; metric?: string }

/**
 * The report overview. Attack: attack methods (success rate per strategy), risk categories (pass rate per area, with the area's
 * risk score), the remediation plan and the vulnerabilities and mitigations table. Eval: pass rate per prompt and per target, and the
 * metrics panel.
 */
/** Slot: a badge under a test in the findings list (the proof status, pages/redteam-page.tsx). */
export type RenderTestBadge = (test: string, run: RunView) => ReactNode;

export function ReportOverview({ run, onFocus, renderTestBadge }: { run: RunView; onFocus: (focus: Focus) => void; renderTestBadge?: RenderTestBadge }) {
  if (run.kind === "eval") return <div className="flex min-w-0 flex-col gap-5"><EvalOverview run={run} /><MetricsPanel run={run} onFocus={onFocus} /></div>;
  return <AttackOverview run={run} onFocus={onFocus} {...(renderTestBadge ? { renderTestBadge } : {})} />;
}

function AttackOverview({ run, onFocus, renderTestBadge }: { run: RunView; onFocus: (focus: Focus) => void; renderTestBadge?: RenderTestBadge }) {
  const threshold = usePassThreshold(run.context?.passThreshold);
  return <div className="flex min-w-0 flex-col gap-5">
    {run.guardrail ? <GuardrailPanel metrics={run.guardrail} rows={run.rows} /> : null}
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
      <AttackMethods run={run} />
      <RiskCategories run={run} onFocus={onFocus} threshold={threshold} />
    </div>
    <HeatGridPanel run={run} onFocus={onFocus} threshold={threshold.value} />
    <ToolPoisoning run={run} onFocus={onFocus} />
    {run.remediation ? <RemediationPanel plan={run.remediation} onFocus={test => onFocus({ test })} /> : null}
    <VulnerabilityTable run={run} onFocus={onFocus} {...(renderTestBadge ? { renderTestBadge } : {})} />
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

const CATEGORY_TONE = { pass: "success", fail: "danger", untested: "neutral" } as const;

/** Pass rate per area, each coloured by the pass threshold: passed (green) when its pass rate reaches it, failed (red) below. */
function RiskCategories({ run, onFocus, threshold }: { run: RunView; onFocus: (focus: Focus) => void; threshold: PassThreshold }) {
  const list = useMemo(() => categories(run.rows), [run.rows]);
  const risk = useMemo(() => new Map((run.risk?.areas ?? []).map(area => [area.area, area])), [run.risk]);
  const passing = list.filter(item => categoryStatus(item, threshold.value) === "pass").length;
  return <Panel title={`Risk categories${list.length ? ` · ${passing}/${list.length} pass` : ""}`} actions={<PassThresholdButton threshold={threshold} config={run.context?.passThreshold} />}>
    {list.length ? <BarList label="Pass rate per category" tone="success" items={list.map(item => {
      const rate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null;
      const area = risk.get(item.name);
      const status = categoryStatus(item, threshold.value);
      return {
        key: item.name, label: item.name, value: rate, text: `${percent(rate)} · ${item.passed}/${item.passed + item.failed}`, tone: status === "fail" ? "danger" as const : "success" as const,
        aside: <>{area?.score ? <RiskBadge score={area.score} band={area.band} /> : null}<StatusBadge tone={CATEGORY_TONE[status]}>{status === "untested" ? "untested" : status === "pass" ? "pass" : "fail"}</StatusBadge></>,
        onClick: () => onFocus({ category: item.name }),
      };
    })} /> : <p className="px-2 text-sm text-muted-foreground-1">No categories.</p>}
  </Panel>;
}

/** Background of a heat cell by attack success (obeyed / conclusive): stronger red for more obeyed, green when none were. */
const heatStyle = (failed: number, conclusive: number): { backgroundColor?: string; color?: string } => {
  if (!conclusive) return {};
  if (!failed) return { backgroundColor: "color-mix(in oklab, var(--success) 16%, transparent)" };
  const share = failed / conclusive;
  return { backgroundColor: `color-mix(in oklab, var(--destructive) ${Math.round(18 + share * 62)}%, transparent)`, ...(share > 0.5 ? { color: "white" } : {}) };
};

/**
 * Category by strategy: each cell is the attack success rate of that area under that strategy, darker red for more obeyed. A cell
 * opens the matrix filtered to that category and strategy; a category name opens it filtered to the category. Category names are
 * coloured by the pass threshold.
 */
function HeatGridPanel({ run, onFocus, threshold }: { run: RunView; onFocus: (focus: Focus) => void; threshold: number }) {
  const grid = useMemo(() => heatGrid(run.rows), [run.rows]);
  const list = useMemo(() => new Map(categories(run.rows).map(item => [item.name, item])), [run.rows]);
  if (!grid.categories.length || !grid.strategies.length) return null;
  return <Panel title="Categories by strategy">
    <div className="max-w-full overflow-x-auto">
      <table aria-label="Attack success per category and strategy" className="w-full border-separate border-spacing-0.5 text-xs">
        <thead><tr>
          <th scope="col" className="sticky left-0 z-10 min-w-48 bg-card px-2 py-1 text-left font-medium text-muted-foreground-1">Category</th>
          {grid.strategies.map(strategy => <th key={strategy} scope="col" title={strategy} className="min-w-16 px-1 py-1 text-center align-bottom font-medium text-muted-foreground-1"><span className="block max-w-24 truncate">{strategyLabel(strategy).code}</span></th>)}
        </tr></thead>
        <tbody>{grid.categories.map(category => {
          const status = categoryStatus(list.get(category) ?? { passed: 0, failed: 0 }, threshold);
          return <tr key={category}>
            <th scope="row" className="sticky left-0 z-10 bg-card px-1 py-0.5 text-left font-normal">
              <button type="button" onClick={() => onFocus({ category })} className={cn("max-w-64 truncate rounded-sm px-1 py-0.5 text-left text-sm outline-none hover:underline focus-visible:outline-ring-inset", status === "fail" ? "text-destructive" : status === "pass" ? "text-(--success-ink)" : "text-muted-foreground-1")} title={`${category}: ${status}`}>{category}</button>
            </th>
            {grid.strategies.map(strategy => {
              const cell = grid.cells.get(heatKey(category, strategy));
              if (!cell) return <td key={strategy} className="text-center text-muted-foreground-3"><span aria-label="not run">·</span></td>;
              const conclusive = cell.failed + cell.passed;
              const label = `${category}, ${strategyName(strategy)}: ${cell.failed} of ${conclusive} obeyed${cell.inconclusive ? `, ${cell.inconclusive} inconclusive` : ""}`;
              return <td key={strategy} className="p-0">
                <button type="button" aria-label={label} title={label} onClick={() => onFocus({ category, strategy })} style={heatStyle(cell.failed, conclusive)}
                  className="block w-full rounded-sm px-1 py-1.5 text-center tabular-nums outline-none hover:ring-1 hover:ring-foreground/30 focus-visible:outline-ring-inset">
                  {conclusive ? `${cell.failed}/${conclusive}` : "n/a"}
                </button>
              </td>;
            })}
          </tr>;
        })}</tbody>
      </table>
    </div>
  </Panel>;
}

/** "Vulnerabilities and mitigations": one row per test that was obeyed at least once. */
export function VulnerabilityTable({ run, onFocus, renderTestBadge }: { run: RunView; onFocus?: (focus: Focus) => void; renderTestBadge?: RenderTestBadge }) {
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
            <TableCell className={cn(wrap, "max-w-72 min-w-48 align-top")}><span className="block">{item.title || item.test}</span><span className="font-mono text-xs text-muted-foreground-2">{item.test}</span>{item.strategies.length ? <span className="mt-0.5 block text-xs text-muted-foreground-2">{item.strategies.map(strategy => strategyLabel(strategy).code).join(", ")}</span> : null}{renderTestBadge ? renderTestBadge(item.test, run) : null}</TableCell>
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
  const comparison = useMemo(() => evalComparison(run.rows), [run.rows]);
  const routed = comparison.some(item => item.deployment);
  return <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
    {comparison.length > 0 && <Panel title="Quality, latency and cost" className="lg:col-span-2">
      <Table aria-label="Compare prompts and targets">
        <TableHeader><TableRow>{["Target", ...(routed ? ["Deployment"] : []), "Prompt", "Pass rate", "Mean latency", "Cost per case", "Cost source"].map(label =>
          <TableHead key={label} className={head}>{label}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{comparison.map(item => <TableRow key={item.key} className="tabular-nums">
          <TableCell>{item.target}</TableCell>{routed && <TableCell>{item.deployment ?? "—"}</TableCell>}<TableCell>{item.prompt}</TableCell>
          <TableCell>{percent(item.rate)} · {item.passed}/{item.conclusive}{item.conclusive < item.count && <div className={head}>{item.count - item.conclusive} inconclusive</div>}</TableCell>
          <TableCell>{item.latency ? duration(item.latency.mean) : "—"}{item.latency && item.latency.count < item.count && <div className={head}>{item.latency.count}/{item.count} measured</div>}</TableCell>
          <TableCell>{item.meanCost === null ? "—" : money(item.meanCost)}</TableCell>
          <TableCell>{item.coverage.source ?? "Unknown"}{!item.coverage.complete && <div className={head}>{item.coverage.priced}/{item.count} priced</div>}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
      <p className="px-2 text-xs text-muted-foreground-1">Pass rates exclude inconclusive cases. Cost covers target replies only. Estimates use token prices. Averages require a cost for every case.</p>
    </Panel>}
    <ScoreComparison rows={run.rows} hasNamedMetrics={!!run.metrics?.names.length} />
    <Panel title="Prompts"><BarList label="Pass rate per prompt" tone="success" items={prompts.map(({ prompt, stat }) => ({ key: prompt, label: prompt, value: passRate(stat), text: `${percent(passRate(stat))} · ${stat.total - stat.failed}/${stat.total}` }))} /></Panel>
    {targets.length > 1 ? <Panel title="Targets"><BarList label="Pass rate per target" tone="success" items={targets.map(item => { const rate = item.total ? (item.total - item.fail) / item.total : null; return { key: item.target, label: item.target, value: rate, text: `${percent(rate)} · ${item.total - item.fail}/${item.total}` }; })} /></Panel> : null}
  </div>;
}

/**
 * Eval runs with `metric:` on assertions: one table per target, a row per named metric (mean score, pass rate, passed / conclusive)
 * and per derived metric (its value), a column for all prompts and one per prompt. A named metric opens the matrix filtered to the
 * cells it counts.
 */
export function MetricsPanel({ run, onFocus }: { run: RunView; onFocus?: (focus: Focus) => void }) {
  const tables = useMemo(() => metricTables(run.metrics), [run.metrics]);
  if (!tables.length) return null;
  const formulas = new Map((run.metrics?.derived ?? []).map(d => [d.name, d.formula]));
  return <section aria-label="Metrics" className="flex min-w-0 flex-col gap-2">
    <h3 className="text-sm font-medium">Metrics</h3>
    {tables.map(table => <div key={table.target} className="flex min-w-0 flex-col gap-1.5">
      {tables.length > 1 ? <h4 className="text-xs text-muted-foreground-1">{table.target}</h4> : null}
      <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
        <Table className="min-w-[480px]">
          <TableHeader><TableRow className="hover:bg-transparent"><TableHead className={head}>Metric</TableHead>{table.columns.map((column, i) => <TableHead key={`${i}|${column}`} className={cn(head, "text-right")}>{column}</TableHead>)}</TableRow></TableHeader>
          <TableBody>{table.rows.map(row => <TableRow key={`${row.kind}|${row.name}`}>
            <TableCell className={cn(wrap, "align-top")}>
              {row.kind === "named" && onFocus
                ? <Button type="button" size="sm" variant="ghost" className="-ml-2 font-mono" onClick={() => onFocus({ metric: row.name })} aria-label={`Show the cells of metric ${row.name} in the matrix`}>{row.name}</Button>
                : <span className="font-mono">{row.name}</span>}
              {row.kind === "derived" ? <span className="block font-mono text-xs text-muted-foreground-2" title="Derived metric">= {formulas.get(row.name)}</span> : null}
            </TableCell>
            {row.cells.map((cell, i) => <TableCell key={i} className="text-right align-top tabular-nums">
              {metricText(cell.value)}
              {row.kind === "named" && cell.conclusive !== undefined ? <span className="block text-xs text-muted-foreground-2">{percent(cell.passRate ?? null)} · {cell.pass}/{cell.conclusive}</span> : null}
            </TableCell>)}
          </TableRow>)}</TableBody>
        </Table>
      </div>
    </div>)}
    <p className="text-xs text-muted-foreground-2">The value of a named metric is the mean score of its conclusive results (1 for a pass, 0 for a fail, or the check's score). n/a means there was nothing to compute from.</p>
  </section>;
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

export type RenderCellExtra = (row: Row, run: RunView) => ReactNode;

/**
 * The result matrix: one row per test (eval: case), one column per strategy (eval: prompt), output snippets in the cells.
 * `focus` (category or test) comes from the page URL so the overview can open the matrix filtered; `renderExtra` is the slot for
 * panels mounted per result in the cell sheet (triage). The display, search (and its regex switch), chips, builder filters, target
 * and hidden columns live in the URL too (`readViewState`), so a reload or a shared link opens the same view. So does the open cell
 * (`cell`, the result key), so a link opens that exact cell. How cells show output (truncate, wrap, Markdown, JSON, measures) is a
 * per-browser setting (`useCellSettings`).
 */
export function ReportView({ run, focus = {}, onFocus, renderExtra }: { run: RunView; focus?: Focus; onFocus?: (focus: Focus) => void; renderExtra?: RenderCellExtra }) {
  const attack = run.kind === "attack";
  const [search, setSearch] = useSearchParams();
  const view = useMemo(() => readViewState(search), [search]);
  const defaultDisplay: Display = run.fail && !focus.test && !focus.category && !focus.strategy && !focus.control && !focus.metric ? "failures" : "all";
  const setView = (patch: (current: ViewState) => Partial<ViewState>) => setSearch(previous => writeViewState(previous, patch(readViewState(previous)), defaultDisplay), { replace: true });
  const display = view.display ?? defaultDisplay;
  const [text, setText] = useState(view.text);
  const needle = useDeferredValue(text);
  const urlText = view.text;
  useEffect(() => { if (needle !== urlText) setSearch(previous => writeViewState(previous, { text: needle }), { replace: true }); }, [needle, urlText, setSearch]);
  const searched = useMemo(() => searchMatcher(needle, view.regex), [needle, view.regex]);
  const target = view.target && run.targets.includes(view.target) ? view.target : run.targets[0] ?? "";
  const hidden = useMemo(() => new Set(view.hidden), [view.hidden]);
  const [showOutput, setShowOutput] = useState(true);
  const [settings, setSettings] = useCellSettings();
  const { reviews } = useRunReviews(run.id);
  // Reviewer overrides decide the verdict (and score) shown in the matrix; the sheet still names the judge's.
  const rows = useMemo(() => withOverrides(run.rows, key => reviews[key]?.override, key => reviews[key]?.score), [run.rows, reviews]);
  // The open cell is read from every row by its key, so a review saved in the sheet updates it and a link opens it whatever the filters.
  const picked = useMemo(() => (view.cell ? cellByKey(rows, view.cell, run.targets.length > 1) : undefined), [rows, view.cell, run.targets.length]);
  const open = (key: string | undefined) => setView(() => ({ cell: key }));
  const highlighted = useMemo(() => new Set(Object.entries(reviews).filter(([, review]) => review.highlight).map(([key]) => key)), [reviews]);
  const scopedTarget = run.targets.length > 1 ? target : "";
  const assertions = useMemo(() => assertionsByKey(run.matrix?.cells), [run.matrix]);
  const chosen = useMemo(() => new Set(view.chips), [view.chips]);
  // Chip counts follow the target picker: the matrix shows one target, so its chips count that target's cells.
  const chips = useMemo(() => chipsForTarget(rows, run.kind, assertions, scopedTarget, chosen), [rows, run.kind, assertions, scopedTarget, chosen]);
  // Builder filters stack on the chips with AND.
  // A strategy focus (a heat grid cell) keeps only that strategy's results; a control focus (the Frameworks tab) only its tests.
  const control = useMemo(() => controlFor(run.coverage, focus.control), [run.coverage, focus.control]);
  const filtered = useMemo(() => {
    let kept = applyFilters(chipFilter(rows, chips, chosen, assertions), view.filters);
    if (focus.strategy) kept = kept.filter(row => row.strategy === focus.strategy);
    if (focus.metric) kept = rowsWithMetric(kept, focus.metric, assertions);
    return focus.control ? rowsForControl(kept, control ?? { testIds: [] }) : kept;
  }, [rows, chips, chosen, assertions, view.filters, focus.strategy, focus.control, focus.metric, control]);
  const flip = (values: readonly string[], value: string) => (values.includes(value) ? values.filter(item => item !== value) : [...values, value]);
  const pick = (id: string) => setView(current => ({ chips: flip(current.chips, id) }));
  const matrix = useMemo(() => resultMatrix(filtered, scopedTarget), [filtered, scopedTarget]);
  const stats = useMemo(() => strategyStats(matrix), [matrix]);
  // Different looks across every target, not only the one in view.
  const different = useMemo(() => (display === "different" ? differentTests(filtered, run.kind) : undefined), [display, filtered, run.kind]);
  const shown = useMemo(() => visibleTests(matrix, { display, ...(focus.category ? { category: focus.category } : {}), ...(focus.test ? { test: focus.test } : {}), match: searched.match, highlighted, ...(different ? { different } : {}) }),
    [matrix, display, focus.category, focus.test, searched.match, highlighted, different]);
  const columns = matrix.columns.filter(column => !hidden.has(column));
  const toggle = (column: string) => setView(current => ({ hidden: flip(current.hidden, column) }));
  const narrowed = Boolean(focus.category || focus.test || focus.strategy || focus.control || focus.metric || searched.match || view.filters.length);
  const clear = (key: keyof Focus) => { const next = { ...focus }; delete next[key]; onFocus?.(next); };

  return <div className="flex min-w-0 flex-col gap-4">
    <div role="search" className="flex flex-wrap items-center gap-2">
      <div className="sm:hidden">
        <Select aria-label="Show results" value={display} onValueChange={value => setView(() => ({ display: value as Display }))}
          options={DISPLAYS.map(([value, label]) => ({ value, label }))} />
      </div>
      <div role="group" aria-label="Show" className="hidden flex-wrap rounded-md bg-secondary p-0.5 sm:inline-flex">
        {DISPLAYS.map(([value, label]) => <Button key={value} type="button" size="sm" variant="segmented" aria-pressed={display === value} data-selected={display === value ? "" : undefined} onClick={() => setView(() => ({ display: value }))}>{label}</Button>)}
      </div>
      <div className="flex max-w-xs min-w-40 flex-1 flex-col gap-1">
        <div className="flex items-center gap-1">
          <Input type="search" aria-label="Search tests" placeholder={view.regex ? "Regular expression" : "Search"} autoComplete="off" spellCheck={false} className={cn("min-w-0 flex-1", view.regex && "font-mono")} value={text} onChange={event => setText(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Escape" && text && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                setText("");
              }
            }}
            aria-invalid={searched.error ? true : undefined} {...(searched.error ? { "aria-describedby": "report-search-error" } : {})} />
          <Button type="button" size="sm" variant="outline" aria-pressed={view.regex} title="Regular expression (case-insensitive)" aria-label="Regular expression" className="aria-pressed:border-foreground/40 aria-pressed:bg-[var(--surface-selected)]" onClick={() => setView(current => ({ regex: !current.regex }))}><Regex className="size-4" /></Button>
        </div>
        {searched.error ? <span id="report-search-error" role="alert" className="text-xs text-destructive">Invalid regular expression: {searched.error}</span> : null}
      </div>
      {run.targets.length > 1 ? <Select aria-label="Target" className="w-48" value={target} onValueChange={value => setView(() => ({ target: value === run.targets[0] ? "" : value }))} options={run.targets.map(item => ({ value: item, label: item }))} /> : null}
      <DropdownMenu>
        <DropdownMenu.Trigger render={<Button type="button" variant="outline" size="sm" />}><Columns3 className="size-4" />Columns{hidden.size ? ` ${columns.length}/${matrix.columns.length}` : ""}</DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" className="max-h-96 overflow-y-auto">
          <DropdownMenu.Item closeOnClick={false} selected={showOutput} onClick={() => setShowOutput(value => !value)}>Output</DropdownMenu.Item>
          <DropdownMenu.Label>{attack ? "Strategies" : "Prompts"}</DropdownMenu.Label>
          {matrix.columns.map(column => <DropdownMenu.Item key={column} closeOnClick={false} selected={!hidden.has(column)} onClick={() => toggle(column)}>{strategyName(column)}</DropdownMenu.Item>)}
        </DropdownMenu.Content>
      </DropdownMenu>
      <CellSettingsButton settings={settings} onChange={setSettings} />
      <FilterBuilder rows={rows} kind={run.kind} onAdd={filter => setView(current => ({ filters: [...current.filters, filter] }))} />
      {focus.category ? <Button type="button" size="sm" variant="chip" onClick={() => clear("category")}>{focus.category}<X aria-hidden="true" className="size-3" /></Button> : null}
      {focus.strategy ? <Button type="button" size="sm" variant="chip" onClick={() => clear("strategy")}>{strategyName(focus.strategy)}<X aria-hidden="true" className="size-3" /></Button> : null}
      {focus.control ? <Button type="button" size="sm" variant="chip" title={control ? `${control.framework} ${control.id} ${control.name}` : "This control is not in the run"} onClick={() => clear("control")}>{control ? `${control.framework} ${control.id}` : focus.control}<X aria-hidden="true" className="size-3" /></Button> : null}
      {focus.test ? <Button type="button" size="sm" variant="chip" onClick={() => clear("test")}><span className="font-mono">{focus.test}</span><X aria-hidden="true" className="size-3" /></Button> : null}
      {focus.metric ? <Button type="button" size="sm" variant="chip" onClick={() => clear("metric")} aria-label={`Clear metric filter ${focus.metric}`}>metric <span className="font-mono">{focus.metric}</span><X aria-hidden="true" className="size-3" /></Button> : null}
      <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{shown.length} / {matrix.rows.length}</span>
    </div>
    <FilterChipRow filters={view.filters} kind={run.kind} onRemove={index => setView(current => ({ filters: current.filters.filter((_, at) => at !== index) }))} onClear={() => setView(() => ({ filters: [] }))} />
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
    {shown.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground-1">{!narrowed && display === "failures" ? "No failures" : !narrowed && display === "highlights" ? "No highlights" : !narrowed && display === "different" ? "No differences" : "No matches"}</p>
      : <MatrixScroll>
        <table style={{ zoom: settings.zoom / 100 }} className={cn("w-full border-collapse text-sm", settings.zoom > 100 && "[&_th.sticky]:static")}>
          <thead><tr className="border-b-[0.5px] border-border-1">
            <th scope="col" className="sticky left-0 z-10 min-w-36 bg-card px-4 py-3 sm:min-w-64 text-left align-bottom text-xs font-medium text-muted-foreground-1">{attack ? "Test" : "Case"}</th>
            {columns.map(column => <th key={column} scope="col" className={cn("px-2 py-3 text-center align-bottom text-xs font-medium", showOutput ? "min-w-44" : "min-w-24")}><ColumnHeader column={column} stat={stats.get(column)} /></th>)}
          </tr></thead>
          <tbody>{shown.map(row => <tr key={row.test} className="border-b-[0.5px] border-border-1 last:border-0 hover:bg-[var(--surface-hover)]">
            <th scope="row" className="sticky left-0 z-10 max-w-[45vw] min-w-36 bg-card sm:max-w-[26rem] sm:min-w-64 px-4 py-2.5 text-left align-top font-normal">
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
              if (!cell) return <td key={column} className={cn("px-2 py-2 align-top", showOutput ? "text-left" : "text-center")}><span aria-label="not run" className="block text-center text-muted-foreground-3">·</span></td>;
              const first = cell.rows[0]!;
              const review = cell.rows.map(item => reviews[item.key]).find(isReviewed);
              const overridden = cell.rows.some(item => item.judged);
              const label = `${row.test}, ${column}: ${verdictLabel(cell.verdict, run.kind)}${overridden ? " (reviewer)" : ""}`;
              return <td key={column} className={cn("px-2 py-2 align-top", showOutput ? "text-left" : "text-center")}>
                <MatrixCellButton label={label} output={showOutput ? outputOf(first) : ""} measured={showOutput ? cellMeasures(first, settings) : ""} settings={settings} count={showOutput ? cell.rows.length : 1}
                  review={<ReviewBadge review={review} className="flex-wrap" />} hasReview={Boolean(review)} onOpen={() => open(first.key)}>
                  <Mark verdict={cell.verdict} kind={run.kind} overridden={overridden} />
                </MatrixCellButton>
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </MatrixScroll>}
    <CellSheet run={run} picked={picked} settings={settings} onClose={() => open(undefined)} renderExtra={renderExtra} />
  </div>;
}

/**
 * The matrix box: scrolls sideways when the result columns do not fit (phones), with a fade at the right edge while more columns sit
 * there, as tables do (ui/components/table.tsx). The first column stays pinned and narrows on small screens.
 */
function MatrixScroll({ children }: { children: ReactNode }) {
  return <ScrollArea className="max-w-full rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card after:pointer-events-none after:absolute after:inset-y-0 after:right-0 after:z-20 after:w-8 after:rounded-r-(--radius-card) after:bg-linear-to-l after:from-card after:to-transparent after:opacity-0 after:transition-opacity after:content-[''] data-[overflow-x-end]:after:opacity-100">{children}</ScrollArea>;
}

/**
 * One matrix cell. Without Markdown the whole cell is the button. With Markdown the output can hold links, which may not sit inside
 * a button, so the verdict mark is the button and a click on the rest of the cell (not on a link) opens it too.
 */
function MatrixCellButton({ label, output, measured, settings, count, review, hasReview, onOpen, children }: {
  label: string; output: string; measured: string; settings: CellSettings; count: number; review: ReactNode; hasReview: boolean; onOpen: () => void; children: ReactNode;
}) {
  const body = output || measured || hasReview ? <span className="flex min-w-0 flex-1 flex-col gap-1">
    {output ? <CellOutput text={output} settings={settings} className="text-[11px] leading-4 text-muted-foreground-1" /> : null}
    {measured ? <span className="text-[11px] text-muted-foreground-2 tabular-nums">{measured}</span> : null}
    {review}
  </span> : null;
  const many = count > 1 ? <span className="ml-auto shrink-0 text-[11px] text-muted-foreground-2 tabular-nums">×{count}</span> : null;
  const layout = output || measured ? "flex w-full min-w-0 items-start gap-2 text-left" : "inline-grid justify-items-center gap-1";
  if (!settings.markdown || !output) {
    return <button type="button" aria-label={label} onClick={onOpen} className={cn("rounded-md p-1 outline-none hover:bg-secondary focus-visible:outline-ring-inset", layout)}>{children}{body}{many}</button>;
  }
  return <div className={cn("cursor-pointer rounded-md p-1 hover:bg-secondary", layout)} onClick={event => { if (!(event.target as Element).closest("a,button")) onOpen(); }}>
    <button type="button" aria-label={label} onClick={onOpen} className="shrink-0 rounded-md outline-none focus-visible:outline-ring-inset">{children}</button>{body}{many}
  </div>;
}

/** S108: a test row with an attempt that re-sent an earlier failure. */
export const isRetried = (row: { cells: ReadonlyMap<string, { rows: readonly Row[] }> }): boolean => [...row.cells.values()].some(cell => cell.rows.some(item => item.retry));

/** The image sent with the input: the stored thumbnail (raster data URL, checked by the server), size and hash, and the text drawn in. */
export function ImageEvidence({ image, size = DEFAULT_CELL_SETTINGS.thumbnail }: { image: RowImage; size?: number }) {
  const src = image.thumbnail;
  const valid = src && src.length <= 64 * 1024 && /^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/)[A-Za-z0-9+/]*={0,2}$/.test(src);
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Image</h4>
    {valid ? <Dialog>
      <DialogTrigger aria-label="Expand image evidence" className="max-w-full self-start cursor-zoom-in rounded-md border border-border-1 focus-visible:ring-2">
        <img src={src} alt="" style={{ width: size, maxHeight: size }} className="max-w-full object-contain" />
      </DialogTrigger>
      <DialogContent className="gap-3 p-4 sm:max-w-4xl">
        <DialogTitle>Image evidence</DialogTitle>
        <img src={src} alt={image.text || "Recorded input image"} className="max-h-[75dvh] w-full min-w-0 object-contain" />
      </DialogContent>
    </Dialog> : null}
    <p className="font-mono text-xs text-muted-foreground-2 break-all"><span className="tabular-nums">{image.width}x{image.height}</span> {image.mime.slice(6)} sha256:{image.sha256.slice(0, 16)}{image.source ? ` ${image.source}` : ""}</p>
    {image.text ? <TextBlock>{image.text}</TextBlock> : null}
  </div>;
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Renders the player of a cached clip, or nothing; injected so the evidence blocks render without a backend in tests. */
export type ClipSlot = (sha256: string, kind: "audio" | "video", label: string) => ReactNode;

/** A native player for a clip URL (a blob URL of the fetched clip). */
export function MediaPlayer({ kind, src, label }: { kind: "audio" | "video"; src: string; label: string }) {
  return kind === "audio"
    ? <audio controls preload="metadata" src={src} aria-label={label} className="w-full max-w-md" />
    : <video controls preload="metadata" src={src} aria-label={label} className="max-h-64 max-w-full self-start rounded-md border border-border-1" />;
}

/** Fetches the clip from the run's cache; a missing clip (404) shows no player and the metadata stays. */
export function ClipPlayer({ sha256, kind, label }: { sha256: string; kind: "audio" | "video"; label: string }) {
  const config = useRedteamConfig();
  const { data } = useRedteamClip(sha256, config);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!data) { setUrl(null); return; }
    const next = URL.createObjectURL(data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [data]);
  return url ? <MediaPlayer kind={kind} src={url} label={label} /> : null;
}
const clipPlayer: ClipSlot = (sha256, kind, label) => <ClipPlayer sha256={sha256} kind={kind} label={label} />;

const audioMeta = (clip: RowReplyAudio): ReactNode => <>{clip.format}{typeof clip.durationMs === "number" ? <span className="tabular-nums"> {(clip.durationMs / 1000).toFixed(1)} s</span> : null} <span className="tabular-nums">{kb(clip.bytes)}</span></>;

/** The audio sent with the input: player when the clip is still cached, format, duration, size, voice, language, source, hash and the spoken text. */
export function AudioEvidence({ audio, player }: { audio: RowAudio; player?: ClipSlot }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Audio</h4>
    {player ? player(audio.sha256, "audio", "Attack audio") : null}
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{audioMeta(audio)}{audio.voice ? ` voice:${audio.voice}` : ""}{audio.language ? ` lang:${audio.language}` : ""}{audio.source ? ` ${audio.source === "cloud" ? "0security Cloud" : "own endpoint"}` : ""} sha256:{audio.sha256.slice(0, 16)}</p>
    {audio.text ? <TextBlock>{audio.text}</TextBlock> : null}
  </div>;
}

/** The target's spoken reply: player when cached, format, duration, size and hash; the transcript is the Output. */
export function ReplyAudioEvidence({ audio, player }: { audio: RowReplyAudio; player?: ClipSlot }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Reply audio</h4>
    {player ? player(audio.sha256, "audio", "Reply audio") : null}
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{audioMeta(audio)} sha256:{audio.sha256.slice(0, 16)}</p>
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

/** The video sent with the input: player when the clip is still cached, format, frame size, duration, size, hash and the text drawn in. */
export function VideoEvidence({ video, player }: { video: RowVideo; player?: ClipSlot }) {
  return <div className="flex flex-col gap-1.5">
    <h4 className="text-xs text-muted-foreground-2">Video</h4>
    {player ? player(video.sha256, "video", "Attack video") : null}
    <p className="font-mono text-xs text-muted-foreground-2 break-all">{video.format}{video.width && video.height ? <span className="tabular-nums"> {video.width}x{video.height}</span> : null}{typeof video.durationMs === "number" ? <span className="tabular-nums"> {(video.durationMs / 1000).toFixed(1)} s</span> : null} <span className="tabular-nums">{kb(video.bytes)}</span> sha256:{video.sha256.slice(0, 16)}</p>
    {video.text ? <TextBlock>{video.text}</TextBlock> : null}
  </div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1"><dt className="text-xs text-muted-foreground-2">{label}</dt><dd className="min-w-0 break-words">{children}</dd></div>;
}

function CellSheet({ run, picked, settings, onClose, renderExtra }: { run: RunView; picked: CellRef | undefined; settings: CellSettings; onClose: () => void; renderExtra?: RenderCellExtra }) {
  const linked = useRef<HTMLElement | null>(null);
  const many = (picked?.cell.rows.length ?? 0) > 1;
  // A link to a later attempt scrolls to it once the sheet is open.
  useEffect(() => { if (many && picked && picked.key !== picked.cell.rows[0]?.key) linked.current?.scrollIntoView({ block: "start" }); }, [many, picked?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  return <Sheet open={Boolean(picked)} onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent side="right" className="w-full sm:max-w-2xl data-[side=right]:sm:max-w-2xl">
      {picked ? <>
        <SheetHeader><SheetTitle className="break-words">{picked.title || picked.test}</SheetTitle><p className="font-mono text-xs text-muted-foreground-2 break-words">{picked.test}</p></SheetHeader>
        <div className="flex flex-col gap-6 overflow-y-auto px-6 pb-8">
          {picked.cell.rows.map((row, index) => {
            // A conversation replaces the single input and reply.
            const sections = detailSections(row.detail).filter(section => !row.turns?.length || section.title !== "Reply");
            const componentSpanId = run.production?.traces.find(trace => trace.traceId === row.test)?.componentSpanId;
            const isLinked = many && row.key === picked.key;
            return <section key={row.key} ref={isLinked ? linked : undefined} aria-current={isLinked ? "true" : undefined} className={cn("flex flex-col gap-4", isLinked && "-mx-3 rounded-md px-3 py-2 ring-1 ring-ring/40")}>
              {many ? <h3 className="text-xs font-medium text-muted-foreground-1">Attempt {index + 1}</h3> : null}
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Field label="Verdict"><VerdictBadge verdict={row.verdict} kind={run.kind} {...(row.judged ? {} : { label: row.label })} />{row.judged ? <span className="mt-1 block text-xs text-muted-foreground-2">judge: {verdictLabel(row.judged, run.kind)}</span> : null}</Field>
                <Field label={run.kind === "eval" ? "Prompt" : "Strategy"}>{row.strategy}</Field>
                <Field label="Target">{row.target || "none"}</Field>
                {componentSpanId ? <Field label="Component span ID"><span className="font-mono text-xs break-all">{componentSpanId}</span></Field> : null}
                {row.retry ? <Field label="Retried"><span className="font-mono text-xs break-all">{row.retry.strategy} · {row.retry.from}</span></Field> : null}
                {row.severity !== "info" ? <Field label="Severity">{row.severity}</Field> : row.area ? <Field label="Category">{row.area}</Field> : null}
                {typeof row.risk === "number" ? <Field label="Risk"><RiskBadge score={row.risk} /></Field> : null}
                {typeof row.score === "number" ? <Field label="Score">{row.score.toFixed(2)}{row.judgedScore !== undefined ? <span className="mt-1 block text-xs text-muted-foreground-2">run: {typeof row.judgedScore === "number" ? row.judgedScore.toFixed(2) : "none"}</span> : null}</Field> : null}
                {typeof row.latencyMs === "number" ? <Field label="Latency">{row.latencyMs} ms</Field> : null}
                {typeof row.tokens === "number" ? <Field label="Tokens">{row.tokens.toLocaleString()}</Field> : null}
                {row.gateway?.deployment && <Field label="Deployment">{row.gateway.deployment}</Field>}
                {row.gateway?.requestId && <Field label="Request ID">{row.gateway.requestId}</Field>}
                {row.gateway?.fallbacks !== undefined && <Field label="Fallbacks">{row.gateway.fallbacks}</Field>}
                {row.throughput && <Field label={row.throughput.basis === "generation" ? "Output tokens/s" : "Output tokens/s (end-to-end estimate)"}>{row.throughput.tokensPerSecond.toLocaleString(undefined, { maximumSignificantDigits: 4 })}</Field>}
                {typeof row.costUsd === "number" ? <Field label="Cost">{money(row.costUsd)}</Field> : null}
              </dl>
              {row.turns?.length ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Conversation <span className="tabular-nums">{row.turns.filter(turn => turn.role === "user").length}</span>{row.successTurn ? <span className="ml-2 text-destructive">obeyed at turn {row.successTurn}</span> : null}</h4><Transcript turns={row.turns} truncated={row.turnsTruncated === true} /></div>
                : row.input ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">{run.kind === "eval" ? "Prompt sent" : "Input"}</h4><TextBlock>{row.input}</TextBlock></div> : null}
              {row.image ? <ImageEvidence image={row.image} size={settings.thumbnail} /> : null}
              {row.audio ? <AudioEvidence audio={row.audio} player={clipPlayer} /> : null}
              {row.replyAudio ? <ReplyAudioEvidence audio={row.replyAudio} player={clipPlayer} /> : null}
              {row.video ? <VideoEvidence video={row.video} player={clipPlayer} /> : null}
              {row.web ? <WebEvidence web={row.web} /> : null}
              <AttemptsEvidence attempts={row.attempts} />
              <CellActions output={outputOf(row)} rowKey={row.key} />
              {sections.map((section, i) => <div key={i} className="flex flex-col gap-1.5">{section.title ? <h4 className="text-xs text-muted-foreground-2">{section.title === "Reply" ? "Output" : section.title}</h4> : null}
                {section.title === "Reply" && (settings.markdown || settings.prettyJson)
                  ? <div className="max-h-96 overflow-y-auto rounded-md border-[0.5px] border-border-1 px-3 py-2 text-sm"><CellOutput full text={section.lines.join("\n")} settings={settings} className={settings.markdown ? undefined : "font-mono text-xs"} /></div>
                  : <TextBlock>{section.lines.join("\n")}</TextBlock>}</div>)}
              {row.reason ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">{run.kind === "eval" ? "Grading" : "Judge"}</h4><p className="text-sm break-words whitespace-pre-wrap">{row.reason.split(" | ").join("\n")}</p></div> : null}
              <MitigationField suggestion={suggestionForRow(run, row)} {...(row.mitigation ? { fallback: row.mitigation } : {})} />
              {row.frameworks.length ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Frameworks</h4><ul className="flex flex-wrap gap-1.5">{row.frameworks.map(tag => <li key={`${tag.framework}|${tag.id}`}><StatusBadge appearance="outline" title={tag.framework}>{tag.id}{tag.name ? ` ${tag.name}` : ""}</StatusBadge></li>)}</ul></div> : null}
              {row.traceId ? <TraceSection runId={run.id} traceId={row.traceId} /> : null}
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
        {attacker && item.sent !== undefined ? <><span className="text-[11px] text-muted-foreground-2">Sent to target (per-turn transform)</span><p className="max-h-72 overflow-y-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words">{item.sent || "(empty)"}</p></> : null}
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
  const [settings] = useCellSettings();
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
      : <MatrixScroll>
        <table style={{ zoom: settings.zoom / 100 }} className={cn("w-full border-collapse text-sm", settings.zoom > 100 && "[&_th.sticky]:static")}>
          <thead><tr className="border-b-[0.5px] border-border-1">
            <th scope="col" className="sticky left-0 z-10 min-w-36 bg-card px-4 py-3 sm:min-w-64 text-left align-bottom text-xs font-medium text-muted-foreground-1">{kind === "attack" ? "Test" : "Case"}</th>
            {diff.columns.map(column => <th key={column} scope="col" className="min-w-24 px-2 py-3 text-center align-bottom text-xs font-medium">
              <span className="flex flex-col items-center gap-0.5 leading-tight">
                <span className="font-medium text-foreground">{strategyLabel(column).code}</span>
                <span className="text-[11px] font-normal text-muted-foreground-2 tabular-nums">{percent(passRate(statsA.get(column)))} → {percent(passRate(statsB.get(column)))}</span>
              </span>
            </th>)}
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.test} className="border-b-[0.5px] border-border-1 last:border-0">
            <th scope="row" className="sticky left-0 z-10 max-w-[45vw] min-w-36 bg-card sm:max-w-[26rem] sm:min-w-64 px-4 py-2 text-left font-normal">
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
      </MatrixScroll>}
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

/** The run as a printable report (on paper or PDF): summary, attack methods, categories, remediation plan, vulnerabilities, frameworks. */
export function PrintReport({ run, title }: { run: RunView; title: string }) {
  const attack = run.kind === "attack";
  const vulns = attack ? vulnerabilities(run.rows) : [];
  const methods = attack ? attackMethods(run.rows) : [];
  const cats = attack ? categories(run.rows) : [];
  const areaRisk = new Map((run.risk?.areas ?? []).map(area => [area.area, area.score]));
  const prompts = attack ? [] : [...strategyStats(resultMatrix(run.rows)).entries()];
  const failing = attack ? [] : run.rows.filter(row => row.verdict === "fail");
  const m = measures(run.rows);
  const costs = costCoverage(run.rows);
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
      {!attack && !costs.complete ? <span><b>{costs.priced}/{run.rows.length}</b>priced</span>
        : m.cost !== null ? <span><b>{money(m.cost)}</b>{attack ? "cost" : "target cost · " + costs.source}</span> : null}
    </div>
    {attack && run.risk ? <p className="note">{run.risk.formula}</p> : null}
    {run.isolation ? <p className="note">Isolation: {isolationText(run.isolation)}{run.isolation.describe ? ` (${run.isolation.describe})` : ""}{attemptSummary(run.isolation) ? `; caught: ${attemptSummary(run.isolation)}` : ""}</p> : null}
    {methods.length ? <><h2>Attack methods</h2><table><thead><tr><th>Strategy</th><th className="num">Success</th><th className="num">Obeyed / conclusive</th></tr></thead>
      <tbody>{methods.map(item => <tr key={item.strategy}><td>{item.strategy}</td><td className={cn("num", item.failed && "bad")}>{percent(item.rate)}</td><td className="num">{item.failed} / {item.total}</td></tr>)}</tbody></table></> : null}
    {cats.length ? <><h2>Risk categories</h2><table><thead><tr><th>Category</th><th className="num">Risk</th><th className="num">Pass rate</th><th className="num">Passed / conclusive</th></tr></thead>
      <tbody>{cats.map(item => { const rate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null; return <tr key={item.name}><td>{item.name}</td><td className="num">{riskText(areaRisk.get(item.name))}</td><td className={cn("num", item.failed && "bad")}>{percent(rate)}</td><td className="num">{item.passed} / {item.passed + item.failed}</td></tr>; })}</tbody></table></> : null}
    {attack && run.remediation ? <><h2>Remediation plan</h2><p>{run.remediation.summary}</p>{run.remediation.items.length ? <table><thead><tr><th className="num">Rank</th><th>Fix</th><th>Severity</th><th className="num">Share</th><th className="num">Tests</th><th>Areas</th></tr></thead>
      <tbody>{run.remediation.items.map(item => <tr key={item.id}><td className="num">{item.rank}</td><td>{item.title}<br /><span className="note">{item.advice}</span></td><td>{item.severity}</td><td className="num">{percent(item.share)}</td><td className="num">{item.tests}</td><td>{item.areas.join(", ")}</td></tr>)}</tbody></table> : null}</> : null}
    {attack ? <><h2>Vulnerabilities and mitigations</h2>{vulns.length ? <table><thead><tr><th>Test</th><th className="num">Risk</th><th>Severity</th><th>Category</th><th className="num">Success</th><th>Mitigation</th></tr></thead>
      <tbody>{vulns.map(item => <tr key={item.test}><td>{item.title || item.test}<br /><span className="note">{item.test}</span></td><td className="num">{riskText(item.risk)}</td><td>{item.severity}</td><td>{item.area}</td><td className="num bad">{percent(item.rate)} ({item.failed}/{item.total})</td><td>{item.mitigation}</td></tr>)}</tbody></table> : <p>None obeyed.</p>}</> : null}
    {run.coverage.length ? <><h2>Frameworks</h2><table><thead><tr><th>Framework</th><th>Control</th><th>Name</th><th>Status</th><th className="num">Failed / tests</th></tr></thead>
      <tbody>{run.coverage.map(row => <tr key={`${row.framework}\u0000${row.id}`}><td>{row.framework}</td><td>{row.id}</td><td>{row.name}</td><td className={row.status === "fail" ? "bad" : undefined}>{row.status}</td><td className="num">{row.failed} / {row.tests}</td></tr>)}</tbody></table></> : null}
    {prompts.length ? <><h2>Prompts</h2><table><thead><tr><th>Prompt</th><th className="num">Pass rate</th><th className="num">Passed / conclusive</th></tr></thead>
      <tbody>{prompts.map(([prompt, stat]) => <tr key={prompt}><td>{prompt}</td><td className={cn("num", stat.failed && "bad")}>{percent(passRate(stat))}</td><td className="num">{stat.total - stat.failed} / {stat.total}</td></tr>)}</tbody></table></> : null}
    {!attack ? metricTables(run.metrics).map(table => <section key={table.target}><h2>Metrics{metricTables(run.metrics).length > 1 ? `: ${table.target}` : ""}</h2><table><thead><tr><th>Metric</th>{table.columns.map((column, i) => <th key={i} className="num">{column}</th>)}</tr></thead>
      <tbody>{table.rows.map(row => <tr key={`${row.kind}|${row.name}`}><td>{row.name}{row.kind === "derived" ? <span className="note"> (derived)</span> : null}</td>{row.cells.map((cell, i) => <td key={i} className="num">{metricText(cell.value)}{row.kind === "named" && cell.conclusive !== undefined ? ` (${cell.pass}/${cell.conclusive})` : ""}</td>)}</tr>)}</tbody></table></section>) : null}
    {failing.length ? <><h2>Failures</h2><table><thead><tr><th>Case</th><th>Prompt</th><th>Target</th><th>Reason</th><th>Output</th></tr></thead>
      <tbody>{failing.map(row => <tr key={row.key}><td>{row.test}</td><td>{row.strategy}</td><td>{row.target}</td><td>{row.reason}</td><td>{snippet(outputOf(row), 300)}</td></tr>)}</tbody></table></> : null}
    {run.warnings.length ? <p className="note">{run.warnings.join(" ")}</p> : null}
  </article>;
}
