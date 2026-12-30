import { useState } from "react";
import { Link } from "react-router-dom";
import { Plus, ShieldAlert } from "lucide-react";
import { errorText } from "@/lib/api-error";
import { displayTime } from "@/lib/display-time";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { Sentinel, TriggerDraft } from "@/sentinels/model";
import { OUTCOME_LABEL, OUTCOME_TONE, blankWatchDraft, describeFailOn, draftFromWatch, outcomeHref, outcomeSummary, useRedteamWatchMutations, useRedteamWatches, watchRequestFromDraft, type RedteamWatch, type WatchDraft } from "@/sentinels/redteam";
import { FieldRow as Row, ScheduleFields } from "./schedule-fields";

function Check({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label htmlFor={id} className="flex items-center gap-2 text-sm"><input id={id} type="checkbox" className="size-4 shrink-0 accent-primary" checked={checked} onChange={event => onChange(event.target.checked)} />{label}</label>;
}

/** The fields of a run watch (eval, trace or red-team config). New and changed watches are off until turned on. */
export function RedteamWatchFields({ draft, setDraft, editing, hasAlert }: { draft: WatchDraft; setDraft: (update: (current: WatchDraft) => WatchDraft) => void; editing?: boolean; hasAlert?: string }) {
  const set = <K extends keyof WatchDraft>(key: K, value: WatchDraft[K]) => setDraft(current => ({ ...current, [key]: value }));
  const setSchedule = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => setDraft(current => ({ ...current, schedule: { ...current.schedule, [key]: value } }));
  return <>
    <Row label="Config" htmlFor="rt-watch-config"><Input id="rt-watch-config" placeholder="redteam.yaml" value={draft.config} onChange={event => set("config", event.target.value)} /></Row>
    <Row label="Kind"><Select aria-label="Kind" value={draft.kind} onValueChange={value => set("kind", value as WatchDraft["kind"])} options={[{ value: "run", label: "Attack run" }, { value: "evals", label: "Evals" }, { value: "traces", label: "Production traces (tracing.pull)" }]} /></Row>
    <ScheduleFields draft={draft.schedule} set={setSchedule} idPrefix="rt-watch" />
    <Row label="Fail on">
      <div className="space-y-2">
        <Check id="rt-watch-regressions" label="Regressions vs previous run" checked={draft.regressions} onChange={value => set("regressions", value)} />
        <div className="grid grid-cols-2 gap-2">
          <Input aria-label="Max hit rate (%)" type="number" min={0} max={100} placeholder="Max hit rate %" value={draft.maxHitRate} onChange={event => set("maxHitRate", event.target.value)} />
          <Input aria-label="Min pass (%)" type="number" min={0} max={100} placeholder="Min pass %" value={draft.minPass} onChange={event => set("minPass", event.target.value)} />
          <Input aria-label="Max pass drop (points)" type="number" min={0} max={100} placeholder="Max pass drop (pts)" value={draft.maxPassDrop} onChange={event => set("maxPassDrop", event.target.value)} />
        </div>
      </div>
    </Row>
    <Row label="Alert URL (optional)" htmlFor="rt-watch-alert"><Input id="rt-watch-alert" type="url" placeholder={editing && hasAlert ? hasAlert : "https://hooks.slack.com/..."} value={draft.alertUrl} onChange={event => set("alertUrl", event.target.value)} /></Row>
    <Check id="rt-watch-unsafe" label="No isolation: local targets run with this host's access (only needed where no sandbox works)" checked={draft.unsafeNoIsolation} onChange={value => set("unsafeNoIsolation", value)} />
  </>;
}

/** Add or edit a red team watch. */
export function RedteamWatchDialog({ sentinel, watch, open, onOpenChange }: { sentinel: Sentinel; watch?: RedteamWatch; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { create, update } = useRedteamWatchMutations(sentinel.id);
  const [draft, setDraft] = useState<WatchDraft>(() => (watch ? draftFromWatch(watch) : blankWatchDraft()));
  const [error, setError] = useState("");
  const busy = create.isPending || update.isPending;
  const submit = async () => {
    const parsed = watchRequestFromDraft(draft, Boolean(watch));
    if (!parsed.ok) { setError(parsed.error); return; }
    setError("");
    try {
      if (watch) await update.mutateAsync({ id: watch.id, version: watch.version, patch: parsed.request });
      else { await create.mutateAsync(parsed.request); setDraft(blankWatchDraft()); }
      onOpenChange(false);
    } catch (cause) { setError(errorText(cause, "Unable to save the run watch.")); }
  };
  return <Dialog open={open} onOpenChange={next => { onOpenChange(next); if (!next) setError(""); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>{watch ? "Edit run watch" : "Add run watch"}</DialogTitle></DialogHeader>
      <div className="space-y-3">
        <RedteamWatchFields draft={draft} setDraft={setDraft} editing={Boolean(watch)} hasAlert={watch?.alert?.host} />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <DialogFooter><Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button type="button" variant="secondary" disabled={busy} onClick={() => void submit()}>{busy ? "Saving" : watch ? "Save" : "Add"}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

function WatchRow({ sentinel, watch, readOnly }: { sentinel: Sentinel; watch: RedteamWatch; readOnly: boolean }) {
  const { update, remove, run } = useRedteamWatchMutations(sentinel.id);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const locked = readOnly || sentinel.status === "archived" || Boolean(watch.otherFolder);
  const change = async (action: () => Promise<unknown>) => { setError(""); try { await action();     } catch (cause) { setError(errorText(cause, "Unable to change the run watch.")); } };
  const last = watch.history[0];
  const when = watch.otherFolder ? "Other project folder" : !watch.enabled ? "Off" : watch.nextFireAt ? `Next ${displayTime(watch.nextFireAt, watch.schedule.timezone)}` : "On";
  return <li className="py-2" data-slot="redteam-watch">
    <div className="flex items-center gap-2.5">
      <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-icon-muted" />
      <button type="button" aria-expanded={open} onClick={() => setOpen(current => !current)} className="min-w-0 flex-1 rounded-md text-left outline-none focus-visible:outline-ring-inset">
        <span className="block truncate text-sm">{watch.config} · {watch.kind === "evals" ? "evals" : watch.kind === "traces" ? "production traces" : "run"}</span>
        <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground-1">{last && <span aria-label={OUTCOME_LABEL[last.status]} className={cn("size-1.5 shrink-0 rounded-full", OUTCOME_TONE[last.status])} />}{watch.summary} · {when}</span>
      </button>
      <Switch aria-label={`${watch.enabled ? "Turn off" : "Turn on"} run watch for ${watch.config}`} checked={watch.enabled} disabled={locked || update.isPending}
        onCheckedChange={enabled => void change(() => update.mutateAsync({ id: watch.id, version: watch.version, patch: { enabled } }))} />
    </div>
    {open && <div className="space-y-2 pt-2 pl-6">
      <p className="text-xs text-muted-foreground-1">Fail on: {describeFailOn(watch.failOn)}{watch.alert ? ` · alert ${watch.alert.host}` : ""}{watch.unsafeNoIsolation ? " · unsafe" : ""}</p>
      {watch.history.length > 0 ? <ul className="space-y-1" aria-label="Last runs">
        {watch.history.slice(0, 10).map(outcome => { const href = outcomeHref(outcome, watch.config, watch.kind); return <li key={`${outcome.at}-${outcome.jobId ?? ""}`} className="flex items-center gap-2 text-xs">
          <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", OUTCOME_TONE[outcome.status])} />
          <span className="w-16 shrink-0">{OUTCOME_LABEL[outcome.status]}</span>
          {href ? <Link to={href} className="shrink-0 tabular-nums underline-offset-2 hover:underline">{displayTime(outcome.at)}</Link> : <span className="shrink-0 tabular-nums">{displayTime(outcome.at)}</span>}
          <span className="min-w-0 truncate text-muted-foreground-1" title={outcome.reasons.join("; ")}>{outcomeSummary(outcome)}</span>
        </li>; })}
      </ul> : <p className="text-xs text-muted-foreground-1">No runs yet.</p>}
      {!locked && <div className="flex items-center gap-1.5">
        <Button type="button" size="xs" variant="secondary" disabled={run.isPending || last?.status === "running"} onClick={() => void change(() => run.mutateAsync(watch.id))}>Run now</Button>
        <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(true)}>Edit</Button>
        <Button type="button" size="xs" variant="ghost" disabled={remove.isPending} onClick={() => void change(() => remove.mutateAsync(watch.id))}>Remove</Button>
      </div>}
    </div>}
    {error && <p role="alert" className="pt-1 pl-6 text-xs text-destructive">{error}</p>}
    {editing && <RedteamWatchDialog key={watch.version} sentinel={sentinel} watch={watch} open={editing} onOpenChange={setEditing} />}
  </li>;
}

/** The Sentinel's scheduled run watches (evals, traces, red team) and their last outcomes. Hidden where the console has none and none can be added. */
export function RedteamWatches({ sentinel, readOnly }: { sentinel: Sentinel; readOnly: boolean }) {
  const watches = useRedteamWatches(sentinel.id);
  const [adding, setAdding] = useState(false);
  const list = watches.data ?? [];
  if (watches.error) return null;
  const canAdd = !readOnly && sentinel.status !== "archived";
  if (!list.length && !canAdd) return null;
  return <section className="space-y-2" aria-label="Run watches">
    <h2 className="text-xs font-medium text-muted-foreground-1">Run watches</h2>
    {list.length > 0 && <ul className="divide-y-[0.5px] divide-border-1">{list.map(watch => <WatchRow key={watch.id} sentinel={sentinel} watch={watch} readOnly={readOnly} />)}</ul>}
    {canAdd && <Button type="button" variant="ghost" size="xs" className="-ml-2" onClick={() => setAdding(true)}><Plus aria-hidden="true" />Add run watch</Button>}
    <RedteamWatchDialog sentinel={sentinel} open={adding} onOpenChange={setAdding} />
  </section>;
}
