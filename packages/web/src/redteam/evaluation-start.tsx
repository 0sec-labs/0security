import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, CheckCircle2, XCircle, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import { newEvaluation, verdict } from "./evaluation";

const sample = [
  ["Where is my order?", "shipping", "shipping", "shipping"],
  ["I was charged twice", "billing", "support", "billing"],
  ["Please cancel my plan", "cancellation", "billing", "cancellation"],
  ["I forgot my password", "access", "access", "support"],
];

/** A transient comparison for pasted responses. No model calls or writes. */
export function EvaluationStart() {
  const [rows, setRows] = useState(sample);
  const [changes, setChanges] = useState(false);
  const scores = rows.map(([, expected, a, b]) => [verdict(expected!, a!), verdict(expected!, b!)]);
  const regressions = scores.filter(([a, b]) => a && b === false).length;
  const shown = rows.map((_, i) => i).filter(i => !changes || scores[i]![0] !== scores[i]![1]);
  return <Card className="gap-0 overflow-hidden p-0">
    <div className="flex flex-wrap items-start justify-between gap-4 p-5">
      <div>
        <p className="text-xs text-muted-foreground-2">Interactive example · Exact match</p>
        <h2 className="mt-2 text-lg font-medium">Support ticket routing</h2>
        <p className="mt-1 text-sm text-muted-foreground-1">Edit the labels to compare two sets of responses. No model calls. Only inputs and expected labels carry over to setup.</p>
      </div>
      <Button size="sm" variant="outline" onClick={() => { setRows(sample); setChanges(false); }}>Reset example</Button>
    </div>
    <div className="flex flex-wrap items-center gap-5 border-y border-border px-5 py-4 text-sm">
      {["Baseline", "Candidate"].map((label, i) => {
        const count = scores.filter(pair => pair[i] !== null).length;
        const passed = scores.filter(pair => pair[i]).length;
        return <div key={label} className="flex items-center gap-3">
          <span>{label}</span>
          <span className="flex gap-1" aria-hidden="true">{scores.slice(0,16).map((pair, j) =>
            <span key={j} className={`h-5 w-2 rounded-sm ${pair[i] === null ? "bg-muted" : pair[i] ? "bg-emerald-500" : "bg-orange-500"}`} />)}</span>
          <span className="font-medium tabular-nums">{count ? `${passed}/${count} passed` : "Unscored"}</span>
        </div>;
      })}
      <span role="status" className="text-muted-foreground-1">{regressions} regression{regressions === 1 ? "" : "s"}</span>
      <label className="ml-auto flex items-center gap-2"><input type="checkbox" checked={changes} onChange={e => setChanges(e.target.checked)} />Changed verdicts only</label>
    </div>
    <div className="overflow-x-auto">
      <Table className="min-w-[700px]">
        <TableHeader><TableRow>{["Input", "Expected", "Baseline", "Candidate"].map(label => <TableHead key={label}>{label}</TableHead>)}<TableHead aria-label="Actions" /></TableRow></TableHeader>
        <TableBody>{shown.map(i => <TableRow key={i}>
          {rows[i]!.map((value,j) => {
            const result = scores[i]![j - 2];
            return <TableCell key={j} className={j === 0 ? "w-2/5" : ""}>
              <div className="flex items-center gap-2">
                <Input aria-label={`${["Input","Expected","Baseline","Candidate"][j]} ${i + 1}`} value={value}
                  onChange={e => setRows(rows.map((row,k) => k === i ? row.map((s,n) => n === j ? e.target.value : s) : row))}
                  className="border-transparent bg-transparent shadow-none hover:border-border" />
                {result === true ? <CheckCircle2 aria-label="Passed" className="size-4 shrink-0 text-emerald-600" /> : result === false ? <XCircle aria-label="Failed" className="size-4 shrink-0 text-orange-500" /> : null}
              </div>
            </TableCell>;
          })}
          <TableCell><Button size="sm" variant="ghost" aria-label={`Delete case ${i + 1}`} onClick={() => setRows(rows.filter((_, k) => k !== i))}><Trash2 /></Button></TableCell>
        </TableRow>)}</TableBody>
      </Table>
      {!shown.length && <p className="p-5 text-sm text-muted-foreground-2">{changes ? "No verdicts changed." : "Add a case to start comparing."}</p>}
    </div>
    <div className="flex flex-wrap justify-between gap-2 border-t border-border p-3">
      <Button variant="ghost" size="sm" onClick={() => { setChanges(false); setRows([...rows, ["","","",""]]); }}><Plus />Add case</Button>
      <Button variant="ghost" size="sm" disabled={!rows.length || rows.some(row => !row[0]?.trim() || !row[1]?.trim())} render={<Link to={newEvaluation} state={{ cases: rows.map(row => row.slice(0, 2)) }} />}>Use these cases <ArrowUpRight /></Button>
    </div>
  </Card>;
}
