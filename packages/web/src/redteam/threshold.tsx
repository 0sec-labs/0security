import { useState } from "react";
import { Gauge } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePersistentState } from "@/lib/use-persistent-state";
import { Popover } from "@/ui/components/popover";
import { effectiveThreshold, readPassThreshold } from "./report";

/** Browser storage key of the pass threshold (scoped per backend by usePersistentState). Null means "use the run's config". */
export const PASS_THRESHOLD_KEY = "redteam-pass-threshold:v1";

export interface PassThreshold {
  /** In effect: this browser's setting, else the run's `report.passThreshold`, else 1. */
  value: number;
  /** Where `value` came from. */
  source: "browser" | "config" | "default";
  /** Sets this browser's threshold (0-1); undefined goes back to the run's config. */
  set: (value: number | undefined) => void;
}

/** The pass threshold for category colouring, kept in localStorage over the run's `report.passThreshold`. */
export function usePassThreshold(config: number | undefined): PassThreshold {
  const [stored, setStored] = usePersistentState<unknown>(PASS_THRESHOLD_KEY, null);
  const own = readPassThreshold(stored);
  return {
    value: effectiveThreshold(stored, config),
    source: own !== undefined ? "browser" : readPassThreshold(config) !== undefined ? "config" : "default",
    set: value => setStored(readPassThreshold(value) ?? null),
  };
}

const asPercent = (value: number) => `${Math.round(value * 1000) / 10}%`;

/** "Pass at 80%" button with a popover to change the threshold, or go back to the run's config value. */
export function PassThresholdButton({ threshold, config }: { threshold: PassThreshold; config: number | undefined }) {
  const [draft, setDraft] = useState(String(Math.round(threshold.value * 100)));
  const commit = () => {
    const value = Number(draft);
    if (draft.trim() && Number.isFinite(value)) threshold.set(Math.min(100, Math.max(0, value)) / 100);
    else setDraft(String(Math.round(threshold.value * 100)));
  };
  return <Popover onOpenChange={open => { if (open) setDraft(String(Math.round(threshold.value * 100))); }}>
    <Popover.Trigger render={<Button type="button" variant="ghost" size="sm" aria-label={`Pass threshold ${asPercent(threshold.value)}`} />}><Gauge aria-hidden="true" className="size-4" />Pass at {asPercent(threshold.value)}</Popover.Trigger>
    <Popover.Content align="end" className="w-72 gap-3">
      <Popover.Title>Pass threshold</Popover.Title>
      <p className="text-xs text-muted-foreground-1">A category passes when at least this share of its conclusive tests passed. Saved in this browser.</p>
      <label className="flex items-center justify-between gap-2 text-sm">Pass at
        <span className="flex items-center gap-1"><Input type="number" inputMode="numeric" min={0} max={100} step={5} aria-label="Pass threshold (percent)" className="h-7 w-20 tabular-nums" value={draft}
          onChange={event => setDraft(event.target.value)} onBlur={commit} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commit(); } }} />%</span>
      </label>
      <p className="text-xs text-muted-foreground-2">{threshold.source === "browser" ? "Your own setting." : threshold.source === "config" ? "From report.passThreshold in the run's config." : "Default: every conclusive test must pass."}</p>
      {threshold.source === "browser" ? <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => { threshold.set(undefined); setDraft(String(Math.round((readPassThreshold(config) ?? 1) * 100))); }}>
        {readPassThreshold(config) !== undefined ? `Use the config value (${asPercent(config!)})` : "Reset to 100%"}
      </Button> : null}
    </Popover.Content>
  </Popover>;
}
