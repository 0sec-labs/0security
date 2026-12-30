import { useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ChartNoAxesColumn, ChevronRight, FileUp, ShieldCheck, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { StatusBadge } from "@/ui/components/status-badge";
import { useRecordVisit } from "@/components/recent-work";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { comparable, useEvaluationLibrary } from "@/components/evaluation-library";
import { readEvaluationReport, REPORT_LIMIT_MIB, type EvaluationSummary } from "@/components/evaluation-report";

const examples: EvaluationSummary[] = [
  { kind: "Evaluation", planned: 20, completed: 20, verdict: false,
    comparison: { regressions: 1, improvements: 2 },
    rows: [
      { label: "Security", counts: { passed: 10, failed: 0, inconclusive: 0 } },
      { label: "Utility", counts: { passed: 8, failed: 2, inconclusive: 0 } },
    ] },
  { kind: "Assessment report", planned: 12, completed: 12, rows: [
    { label: "High", counts: { passed: 3, failed: 1, inconclusive: 0 } },
    { label: "Medium", counts: { passed: 7, failed: 0, inconclusive: 1 } },
  ] },
];

function Verdict({ report }: { report: EvaluationSummary }) {
  const { rows, verdict, completed, planned } = report;
  const uncertain = rows.reduce((sum, row) => sum + row.counts.inconclusive, 0);
  const failed = rows.some(row => row.counts.failed);
  if (!completed || uncertain === completed) return <StatusBadge>No conclusive results</StatusBadge>;
  if (verdict === false || (verdict === undefined && failed)) {
    return <StatusBadge tone="danger">{verdict === false ? "Suite failed" : "Failures to review"}</StatusBadge>;
  }
  if (completed < planned || uncertain) return <StatusBadge tone="warning">Needs review</StatusBadge>;
  return <StatusBadge tone="success">{verdict ? "Suite passed" : "All tests clear"}</StatusBadge>;
}

function Breakdown({ report, title }: { report: EvaluationSummary; title: string }) {
  const { rows, completed, planned, comparison } = report;
  return <section className="min-w-0 space-y-4 rounded-(--radius-card) border border-border-1 bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="break-all text-sm font-medium">{title}</h2><Verdict report={report} />
    </div>
    <p className="text-xs text-muted-foreground">{completed} of {planned} recorded
      {completed < planned && <span className="ml-2 text-warning">Incomplete · {planned - completed} not recorded</span>}
    </p>
    {!!completed && <table className="w-full text-right text-xs tabular-nums">
      <thead className="text-muted-foreground"><tr>
        <th className="py-2 text-left font-normal">{report.kind === "Assessment report" ? "Severity" : "Category"}</th>
        <th className="font-normal">Passed</th><th className="font-normal">Failed</th><th className="font-normal">Inconclusive</th>
      </tr></thead>
      <tbody>{rows.map(({ label, counts }) => <tr key={label} className="border-t border-border-1">
        <th scope="row" className="py-3 text-left font-medium">{label}</th>
        <td>{counts.passed}</td><td className={counts.failed ? "font-medium text-destructive" : undefined}>{counts.failed}</td>
        <td>{counts.inconclusive}</td>
      </tr>)}</tbody>
    </table>}
    {comparison && <p className="text-xs text-muted-foreground">CLI baseline · {comparison.regressions} worse · {comparison.improvements} better</p>}
  </section>;
}

export function EvaluationsPage() {
  const [params, navigate] = useSearchParams();
  const { entries, save, remove } = useEvaluationLibrary();
  const [preview, setPreview] = useState<EvaluationSummary>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const selected = entries.find(entry => entry.id === params.get("report"));
  const example = examples.find(item => item.kind === params.get("example"));
  const report = selected?.summary ?? example ?? (params.has("preview") ? preview : undefined);
  const matches = report && !example ? entries.filter(item => item !== selected && comparable(item.summary, report)) : [];
  const other = matches.find(item => item.id === params.get("compare"));
  const title = selected?.name ?? (example ? "Example · " + example.kind : report?.kind);
  useBreadcrumbLabel(title);
  const forgetReport = useRecordVisit("Report", `/evals/reports?report=${selected?.id}`, selected?.name);
  const open = async (file: File) => {
    setReading(true);
    setError(undefined);
    const result = await readEvaluationReport(file);
    setReading(false);
    if (typeof result === "string") return setError(result);
    setPreview(result);
    setName("");
    navigate({ preview: "1" });
  };
  const importButton = <Button variant="secondary" size="sm" disabled={reading} onClick={() => input.current?.click()}>
    <FileUp aria-hidden="true" />{reading ? "Reading…" : "Open report"}
  </Button>;
  return <>
    {!report && <input type="file" ref={input} hidden accept=".json,application/json" onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) void open(file);
    }} />}
    <PageHeader title={title ?? "Reports"} summary={report ? selected?.summary.kind : "Compare evaluation and assessment reports. Files stay on this device."}
      actions={report ? <Button variant="ghost" size="sm" onClick={() => { setError(undefined); setPreview(undefined); navigate({}); }}><ArrowLeft />All reports</Button> : importButton} />
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {report ? <div className="space-y-6">
      {!example && <div className="flex flex-wrap items-center justify-between gap-3">
        {matches.length ? <label className="flex min-w-0 items-center gap-2 text-sm">Compare with
          <select className="min-w-0 max-w-52 rounded-md border border-border-1 bg-card p-2" value={other?.id ?? ""}
            onChange={event => { const next = new URLSearchParams(params); next.set("compare", event.target.value); navigate(next); }}>
            <option value="">Select a version</option>
            {matches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label> : <p className="text-xs text-muted-foreground">Compare complete reports with matching test cases.</p>}
        {selected && <Button size="sm" variant="ghost" onClick={() => setDeleting(true)}><Trash2 />Remove</Button>}
      </div>}
      <div className={other ? "grid gap-4 md:grid-cols-2" : ""}>
        <Breakdown title={selected?.name ?? report.kind} report={report} />
        {other && <Breakdown title={other.name} report={other.summary} />}
      </div>
      {example ? <p className="text-sm text-muted-foreground">{example.kind === "Evaluation"
        ? "Every security check passed, but two ordinary tasks failed. Check whether the new rules block legitimate work."
        : "Review the high-severity failure first. One medium-severity test still needs a conclusive result."}</p>
        : !selected && <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          const problem = save(name, report);
          if (problem) return setError(problem);
          setPreview(undefined);
          navigate({}, { replace: true });
        }}>
          <label htmlFor="report-name" className="text-sm font-medium">Model or version</label>
          <div className="flex flex-wrap gap-2">
            <Input id="report-name" className="min-w-36 flex-1" placeholder="e.g. Support agent v2" required maxLength={100} value={name} onChange={event => setName(event.target.value)} />
            <Button type="submit" disabled={!name.trim()}>Save summary</Button>
          </div>
          <p className="text-xs text-muted-foreground">Only the name, totals and a test fingerprint stay in this browser.</p>
        </form>}
      {selected && <ConfirmDialog open={deleting} onOpenChange={setDeleting} title="Remove saved summary?" description={selected.name}
        destructive confirmLabel="Remove" onConfirm={() => {
          const problem = remove(selected.id);
          setDeleting(false);
          if (problem) return setError(problem);
          forgetReport();
          navigate({}, { replace: true });
        }} />}
    </div> : <div className="space-y-7">
      {entries.length ? <section className="space-y-3">
        <h2 className="text-sm font-medium">Saved in this browser</h2>
        <ul className="divide-y divide-border-1 rounded-(--radius-card) border border-border-1 bg-card">
          {entries.map(entry => <li key={entry.id}><Link to={"?report=" + entry.id} className="flex items-center gap-3 px-4 py-3 ui-row-hover">
            <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{entry.name}</div>
              <div className="text-xs text-muted-foreground">{entry.summary.kind} · {new Date(entry.savedAt).toLocaleDateString()}</div></div>
            <Verdict report={entry.summary} /><ChevronRight className="size-4 text-muted-foreground" />
          </Link></li>)}
        </ul>
      </section> : <>
        <button type="button" disabled={reading} className="flex w-full flex-col items-center gap-2 rounded-(--radius-card) border border-dashed border-border-2 px-4 py-10 ui-row-hover"
          onDragOver={event => event.preventDefault()} onDrop={event => {
            event.preventDefault();
            const file = event.dataTransfer.files[0];
            if (file && !reading) void open(file);
          }} onClick={() => input.current?.click()}>
          <FileUp className="mb-1 size-6 text-muted-foreground" />
          <span className="text-sm font-medium">Drop a CLI report or choose a file</span>
          <span className="text-xs text-muted-foreground">JSON · Up to {REPORT_LIMIT_MIB} MiB · Read locally</span>
        </button>
        <section className="space-y-3">
          <h2 className="text-sm font-medium">Explore an example</h2>
          <div className="grid gap-3 sm:grid-cols-2">{examples.map(item => {
            const Icon = item.kind === "Evaluation" ? ChartNoAxesColumn : ShieldCheck;
            return <Link key={item.kind} to={"?example=" + encodeURIComponent(item.kind)} className="flex items-start gap-3 rounded-(--radius-card) border border-border-1 bg-card p-4 ui-row-hover">
              <Icon className="size-4 shrink-0 text-muted-foreground" />
              <span className="space-y-1"><span className="block text-sm font-medium">{item.kind}</span>
                <span className="block text-xs text-muted-foreground">{item.kind === "Evaluation" ? "Compare safety and task completion" : "Review failures by severity"}</span>
              </span><ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
            </Link>;
          })}</div>
        </section>
      </>}
    </div>}
  </>;
}
