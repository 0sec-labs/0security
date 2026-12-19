import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { selectImprovement, type ImprovementDecision } from "@0/engine/shared/improvement";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { candidatesFor, savingsOptions, savingsTarget, type OptimizationRun } from "./optimization";

function evidence(result: ImprovementDecision) {
  const savings = result.savingsPercent;
  const cost = savings === null ? "savings unavailable" : savings === 0 ? "same cost" :
    `${Number(Math.abs(savings).toPrecision(3))}% ${savings > 0 ? "cheaper" : "more expensive"}`;
  return `${result.matched} matched · ${result.wins} wins · ${result.regressions} regressions · ${cost}`;
}

/** Local review of saved results. Choosing a comparison never changes a prompt file or label. */
export function ImprovementReview({ run, baseline, onReview }: {
  run: OptimizationRun; baseline: string; onReview: (id: string, set: "development" | "holdout") => void;
}) {
  const [search, update] = useSearchParams();
  const savings = savingsTarget(search, run.minSavingsPercent);
  const saved = run.minSavingsPercent;
  const options = saved === undefined || savingsOptions.some(option => option.value === String(saved))
    ? savingsOptions : [...savingsOptions, { label: saved + "%", value: String(saved) }];
  const selection = useMemo(() => selectImprovement(run, {
    baseline, candidates: candidatesFor(run, baseline),
    ...(run.minPass !== undefined ? { minPassRate: run.minPass } : {}),
    ...(savings ? { minSavingsPercent: Number(savings) } : {}),
  }), [run, baseline, savings]);
  const { winner, recommendation, reasons, development, holdout } = selection;
  const summary = recommendation === "promote" ? "Ready for review" : recommendation === "keep" ? "Keep baseline" : "Insufficient evidence";
  return <section aria-label="Auto-improve recommendation" className="min-w-0 space-y-2 rounded-md border border-border-1 p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="min-w-0 font-medium break-all" aria-live="polite">{summary}{winner && holdout && ` · ${winner}`}</h2>
      <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground-1">Minimum target savings
        <Select size="sm" aria-label="Minimum target savings" value={savings} options={options} onValueChange={next => {
          const params = new URLSearchParams(search);
          if (next === (saved === undefined ? "" : String(saved))) params.delete("savings");
          else params.set("savings", next || "none");
          update(params, { replace: true });
        }} />
      </label>
    </div>
    {reasons.length > 0 && <p className="text-xs text-muted-foreground-1">{reasons.join(" ")}</p>}
    {winner && holdout && <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs">Holdout · {evidence(holdout)}</span>
      <Button size="sm" variant="outline" onClick={() => onReview(winner, "holdout")}>Review holdout</Button>
    </div>}
    {development.length > 0 && <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground-1">Development results ({development.length})</summary>
      <p className="my-2 text-muted-foreground-1">Ranked by wins, then target savings. Only the best qualifying variant is checked on held-out cases. Generation costs are excluded.</p>
      {development.map(result => <div key={result.candidate.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-border-1 py-2">
        <div className="min-w-0 space-y-1">
          <strong className="break-all">{result.candidate.id}</strong>
          <p>{evidence(result)}</p>
          {!!result.reasons.length && <p className="text-muted-foreground-1">{result.reasons.join(" ")}</p>}
        </div>
        <Button size="sm" variant="ghost" aria-label={`Inspect ${result.candidate.id}`} onClick={() => onReview(result.candidate.id, "development")}>Inspect</Button>
      </div>)}
    </details>}
  </section>;
}
