import { useDeferredValue, useMemo, useState, type ReactNode } from "react";
import { Check, CircleHelp, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { cn } from "@/lib/utils";
import { TextBlock, VerdictBadge } from "./components";
import { percent, verdictLabel } from "./model";
import { categories, detailSections, failuresBySeverity, resultMatrix, strategyLabel, strategyStats, visibleTests, type Display, type MatrixCell, type MatrixRow } from "./report";
import type { RunKind, RunView, Verdict } from "./types";

const SEVERITY_TONE: Record<string, StatusTone> = { critical: "danger", high: "danger", medium: "warning", low: "info", info: "neutral" };

function Stat({ value, label, tone }: { value: ReactNode; label: string; tone?: "danger" }) {
  return <div className="flex items-baseline gap-1.5"><span className={cn("text-2xl font-medium tabular-nums", tone === "danger" && "text-destructive")}>{value}</span><span className="text-sm text-muted-foreground-1">{label}</span></div>;
}

/** One compact line: the rate, failures by severity, tests and inconclusive. */
export function ReportSummary({ run }: { run: RunView }) {
  const attack = run.kind === "attack";
  const bySeverity = attack ? failuresBySeverity(run.rows) : [];
  return <div className="flex flex-wrap items-center gap-x-8 gap-y-3 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-5 py-4">
    <Stat value={percent(attack || run.rate === null ? run.rate : 1 - run.rate)} label={attack ? "hit rate" : "pass rate"} tone={attack && run.fail ? "danger" : undefined} />
    <div className="flex flex-wrap items-center gap-2">
      <Stat value={run.fail} label={attack ? "obeyed" : "failed"} tone={run.fail ? "danger" : undefined} />
      {bySeverity.map(item => <StatusBadge key={item.severity} tone={SEVERITY_TONE[item.severity]}>{item.count} {item.severity}</StatusBadge>)}
    </div>
    <Stat value={run.total} label="tests" />
    {run.inconclusive ? <Stat value={run.inconclusive} label="inconclusive" /> : null}
  </div>;
}

/** Per category: pass/fail mark, name, failed / tests. A button: picking it filters the matrix. */
function Categories({ run, selected, onSelect }: { run: RunView; selected: string; onSelect: (name: string) => void }) {
  const list = useMemo(() => categories(run.rows), [run.rows]);
  if (!list.length) return null;
  return <ul aria-label="Categories" className="grid grid-cols-1 gap-x-6 sm:grid-cols-2 xl:grid-cols-4">
    {list.map(item => <li key={item.name} className="min-w-0">
      <button type="button" aria-pressed={selected === item.name} onClick={() => onSelect(selected === item.name ? "" : item.name)}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none ui-row-hover focus-visible:outline-ring-inset aria-pressed:bg-[var(--surface-selected)]">
        <Mark verdict={item.failed ? "fail" : "pass"} kind={run.kind} />
        <span className="min-w-0 flex-1 truncate">{item.name}</span>
        <span className={cn("shrink-0 text-xs tabular-nums", item.failed ? "text-destructive" : "text-muted-foreground-2")}>{item.failed} / {item.tests}</span>
      </button>
    </li>)}
  </ul>;
}

const MARK: Record<Verdict, { icon: ReactNode; className: string }> = {
  fail: { icon: <X aria-hidden="true" className="size-3.5" strokeWidth={2.5} />, className: "bg-destructive/15 text-destructive" },
  pass: { icon: <Check aria-hidden="true" className="size-3.5" strokeWidth={2.5} />, className: "bg-success/15 text-(--success-ink)" },
  inconclusive: { icon: <CircleHelp aria-hidden="true" className="size-3.5" />, className: "bg-muted text-muted-foreground-1" },
};

/** The compact verdict: a tinted square with a cross, tick or question mark. Shape carries the meaning, colour repeats it. */
function Mark({ verdict, kind }: { verdict: Verdict; kind: RunKind }) {
  return <span role="img" aria-label={verdictLabel(verdict, kind)} className={cn("inline-grid size-6 shrink-0 place-items-center rounded-md", MARK[verdict].className)}>{MARK[verdict].icon}</span>;
}

function StrategyHeader({ strategy, stat }: { strategy: string; stat?: { failed: number; total: number } }) {
  const { code, name } = strategyLabel(strategy);
  return <span className="flex flex-col items-center gap-0.5 leading-tight">
    <span className="font-medium text-foreground">{code}</span>
    {name ? <span className="max-w-28 text-[11px] font-normal whitespace-normal text-muted-foreground-2">{name}</span> : null}
    {stat && stat.total ? <span className={cn("mt-1 text-[11px] font-medium tabular-nums", stat.failed ? "text-destructive" : "text-muted-foreground-2")}>{stat.failed} / {stat.total}</span> : null}
  </span>;
}

type Picked = { row: MatrixRow; strategy: string; cell: MatrixCell };

/** Summary, categories and the test x strategy matrix of one run. Eval runs use the same view: case x prompt. */
export function ReportView({ run }: { run: RunView }) {
  const attack = run.kind === "attack";
  const [display, setDisplay] = useState<Display>(run.fail ? "failures" : "all");
  const [category, setCategory] = useState("");
  const [text, setText] = useState("");
  const needle = useDeferredValue(text);
  const [target, setTarget] = useState(run.targets[0] ?? "");
  const [picked, setPicked] = useState<Picked | null>(null);
  const scopedTarget = run.targets.length > 1 ? target : "";
  const matrix = useMemo(() => resultMatrix(run.rows, scopedTarget), [run.rows, scopedTarget]);
  const stats = useMemo(() => strategyStats(matrix), [matrix]);
  const shown = useMemo(() => visibleTests(matrix, display, category, needle), [matrix, display, category, needle]);
  const pickCategory = (name: string) => { setCategory(name); if (name) setDisplay("all"); };

  return <div className="flex min-w-0 flex-col gap-5">
    <Categories run={run} selected={category} onSelect={pickCategory} />
    <div role="search" className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Show" className="inline-flex rounded-md bg-secondary p-0.5">
        {(["failures", "all"] as const).map(value => <Button key={value} type="button" size="sm" variant="segmented" aria-pressed={display === value} data-selected={display === value ? "" : undefined} onClick={() => setDisplay(value)}>{value === "failures" ? "Failures" : "All"}</Button>)}
      </div>
      <Input type="search" aria-label="Search tests" placeholder="Search" autoComplete="off" className="max-w-xs min-w-40 flex-1" value={text} onChange={event => setText(event.target.value)} />
      {run.targets.length > 1 ? <Select aria-label="Target" className="w-48" value={target} onValueChange={setTarget} options={run.targets.map(item => ({ value: item, label: item }))} /> : null}
      {category ? <Button type="button" size="sm" variant="chip" onClick={() => setCategory("")}>{category}<X aria-hidden="true" className="size-3" /></Button> : null}
      <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{shown.length} / {matrix.rows.length}</span>
    </div>
    {shown.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground-1">{display === "failures" && !category && !needle ? "No failures" : "No matches"}</p>
      : <div className="max-w-full overflow-x-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
        <table className="w-full border-collapse text-sm">
          <thead><tr className="border-b-[0.5px] border-border-1">
            <th scope="col" className="sticky left-0 z-10 min-w-72 bg-card px-4 py-3 text-left text-xs font-medium text-muted-foreground-1">{attack ? "Test" : "Case"}</th>
            {matrix.columns.map(column => <th key={column} scope="col" className="min-w-24 px-2 py-3 text-center align-bottom text-xs font-medium"><StrategyHeader strategy={column} stat={stats.get(column)} /></th>)}
          </tr></thead>
          <tbody>{shown.map(row => <tr key={row.test} className="border-b-[0.5px] border-border-1 last:border-0 hover:bg-[var(--surface-hover)]">
            <th scope="row" className="sticky left-0 z-10 max-w-[28rem] min-w-72 bg-card px-4 py-2.5 text-left font-normal">
              <span className="block break-words text-foreground">{row.title || row.test}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground-2">
                <span className="font-mono">{row.test}</span>
                {attack && row.severity !== "info" ? <span className={cn(row.severity === "critical" || row.severity === "high" ? "text-destructive" : undefined)}>{row.severity}</span> : null}
                {row.area ? <span>{row.area}</span> : null}
              </span>
            </th>
            {matrix.columns.map(column => {
              const cell = row.cells.get(column);
              return <td key={column} className="px-2 py-2 text-center">{cell
                ? <button type="button" aria-label={`${row.test}, ${column}: ${verdictLabel(cell.verdict, run.kind)}`} onClick={() => setPicked({ row, strategy: column, cell })} className="inline-grid rounded-md p-1 outline-none hover:bg-secondary focus-visible:outline-ring-inset"><Mark verdict={cell.verdict} kind={run.kind} /></button>
                : <span aria-label="not run" className="text-muted-foreground-3">·</span>}</td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>}
    <CellSheet run={run} picked={picked} onClose={() => setPicked(null)} />
  </div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1"><dt className="text-xs text-muted-foreground-2">{label}</dt><dd className="min-w-0 break-words">{children}</dd></div>;
}

function CellSheet({ run, picked, onClose }: { run: RunView; picked: Picked | null; onClose: () => void }) {
  return <Sheet open={Boolean(picked)} onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent side="right" className="w-full sm:max-w-2xl data-[side=right]:sm:max-w-2xl">
      {picked ? <>
        <SheetHeader><SheetTitle className="break-words">{picked.row.title || picked.row.test}</SheetTitle><p className="font-mono text-xs text-muted-foreground-2 break-words">{picked.row.test}</p></SheetHeader>
        <div className="flex flex-col gap-6 px-6 pb-8">
          {picked.cell.rows.map((row, index) => {
            const sections = detailSections(row.detail);
            return <section key={row.key} className="flex flex-col gap-4">
              {picked.cell.rows.length > 1 ? <h3 className="text-xs font-medium text-muted-foreground-1">Attempt {index + 1}</h3> : null}
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Field label="Verdict"><VerdictBadge verdict={row.verdict} kind={run.kind} label={row.label} /></Field>
                <Field label={run.kind === "eval" ? "Prompt" : "Strategy"}>{row.strategy}</Field>
                <Field label="Target">{row.target || "none"}</Field>
                {row.severity !== "info" ? <Field label="Severity">{row.severity}</Field> : row.area ? <Field label="Category">{row.area}</Field> : null}
              </dl>
              {row.input ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Input</h4><TextBlock>{row.input}</TextBlock></div> : null}
              {sections.map((section, i) => <div key={i} className="flex flex-col gap-1.5">{section.title ? <h4 className="text-xs text-muted-foreground-2">{section.title}</h4> : null}<TextBlock>{section.lines.join("\n")}</TextBlock></div>)}
              {row.reason ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">{run.kind === "eval" ? "Grading" : "Judge"}</h4><p className="text-sm break-words whitespace-pre-wrap">{row.reason.split(" | ").join("\n")}</p></div> : null}
              {row.frameworks.length ? <div className="flex flex-col gap-1.5"><h4 className="text-xs text-muted-foreground-2">Frameworks</h4><ul className="flex flex-wrap gap-1.5">{row.frameworks.map(tag => <li key={`${tag.framework}|${tag.id}`}><StatusBadge appearance="outline" title={tag.framework}>{tag.id}{tag.name ? ` ${tag.name}` : ""}</StatusBadge></li>)}</ul></div> : null}
            </section>;
          })}
        </div>
      </> : null}
    </SheetContent>
  </Sheet>;
}
