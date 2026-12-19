import { useMemo, useState } from "react";
import { Select } from "@/components/ui/select";
import { HeadToHeadChart, ScoreHistogram } from "./components";
import { headToHead, scoreHistogram } from "./report";
import type { Row } from "./types";

export function ScoreComparison({ rows, hasNamedMetrics }: { rows: readonly Row[]; hasNamedMetrics?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!rows.some(row => Number.isFinite(row.score))) return hasNamedMetrics
    ? <p className="text-sm text-muted-foreground-1 lg:col-span-2">Named metrics are summarized separately. Set a case threshold to compare individual scores.</p>
    : null;
  return <details className="min-w-0 rounded-(--radius-card) border border-border-1 bg-card p-3 lg:col-span-2"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">Compare scores</summary>
    {open && <ScoreCharts rows={rows} />}
  </details>;
}

export function ScoreCharts({ rows }: { rows: readonly Row[] }) {
  const scored = useMemo(() => rows.filter(row => Number.isFinite(row.score)), [rows]);
  const prompts = useMemo(() => [...new Set(scored.map(row => row.strategy))], [scored]);
  const targets = useMemo(() => [...new Set(scored.map(row => row.target))], [scored]);
  const [byTarget, setByTarget] = useState(false);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const axis = targets.length > 1 && (byTarget || prompts.length < 2) ? "target" : "prompt";
  const names = axis === "prompt" ? prompts : targets;
  const a = names.includes(first) ? first : names[0]!;
  const b = second !== a && names.includes(second) ? second : names.find(name => name !== a);
  const options = names.map(value => ({ value, label: value }));
  const pair = b === undefined ? null : headToHead(rows, { axis, a, b });
  return <div className="mt-3 flex min-w-0 flex-col gap-3">
    {prompts.length > 1 && targets.length > 1 && <Select aria-label="Compare by" className="max-w-44" value={axis}
      options={[{ value: "prompt", label: "Prompts" }, { value: "target", label: "Targets" }]}
      onValueChange={value => { setByTarget(value === "target"); setFirst(""); setSecond(""); }} />}
    <div className={b === undefined ? "min-w-0" : "grid min-w-0 gap-4 lg:grid-cols-2"}>
      <div className="flex min-w-0 flex-col gap-3">
        {[a, b].map((name, i) => {
          if (name === undefined) return null;
          const histogram = scoreHistogram(scored.filter(row => (axis === "prompt" ? row.strategy : row.target) === name));
          if (!histogram) return null;
          return <div className="min-w-0" key={i}>
            {options.length <= 2 ? <h4 className="break-all text-sm">{b === undefined ? "Score distribution" : name}</h4> :
              <Select aria-label={`${i ? "Second" : "First"} ${axis}`} value={name} options={options.filter(item => item.value !== (i ? a : b))}
                onValueChange={i ? setSecond : setFirst} />}
            <ScoreHistogram {...histogram} />
          </div>;
        })}
      </div>
      {b !== undefined && <div className="min-w-0">
        {pair ? <><p className="mb-2 text-sm">{pair.points.length} matched {pair.points.length === 1 ? "pair" : "pairs"}</p><HeadToHeadChart data={pair} /></>
          : <p className="text-sm text-muted-foreground-1">No unique pairs have scores for both selections.</p>}
      </div>}
    </div>
  </div>;
}
