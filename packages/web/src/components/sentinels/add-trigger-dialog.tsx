import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select } from "@/components/ui/select";
import { ModelRow } from "./profile-rows";
import type { AgentModelPick } from "@/lib/agent-create-model";
import { FieldRow as Row, ScheduleFields } from "./schedule-fields";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCreateAutomation } from "@/components/automations/use-automations";
import { useSentinelMutations, useSentinelPresets } from "@/sentinels/api";
import { blankTriggerDraft, triggerRequestFromDraft, type Sentinel, type SentinelAutomation, type TriggerDraft } from "@/sentinels/model";
import { blankWatchDraft, useRedteamWatchMutations, watchRequestFromDraft, type WatchDraft } from "@/sentinels/redteam";
import { RedteamWatchFields } from "./redteam-watches";

/** Adds a trigger. With no automation yet it makes one that wakes the Sentinel to do its job. New triggers are created off; turning one on needs the approval dialog. */
export function AddTriggerDialog({ sentinel, automations, open, onOpenChange }: { sentinel: Sentinel; automations: SentinelAutomation[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { createTrigger } = useSentinelMutations();
  const createAutomation = useCreateAutomation();
  const presets = useSentinelPresets(open);
  const [draft, setDraft] = useState<TriggerDraft>(() => blankTriggerDraft(automations[0]?.id));
  const [runBudget, setRunBudget] = useState("");
  const [runModel, setRunModel] = useState<AgentModelPick | null>(null);
  const [error, setError] = useState("");
  const set = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => setDraft(current => ({ ...current, [key]: value }));
  const current = automations.some(item => item.id === draft.automationId) ? draft.automationId : automations[0]?.id ?? "";
  const [creating, setCreating] = useState(false);
  // A run watch is a scheduled `redteam run|evals|traces` with regression alerts, kept apart from the thread's triggers.
  const [redteam, setRedteam] = useState(false);
  const [watchDraft, setWatchDraft] = useState<WatchDraft>(blankWatchDraft);
  const watches = useRedteamWatchMutations(sentinel.id);
  const submitRedteam = async () => {
    const parsed = watchRequestFromDraft(watchDraft);
    if (!parsed.ok) { setError(parsed.error); return; }
    setError("");
    try { await watches.create.mutateAsync(parsed.request); onOpenChange(false); setWatchDraft(blankWatchDraft());     } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to add the run watch."); }
  };
  const submit = async () => {
    if (redteam) { await submitRedteam(); return; }
    const parsed = triggerRequestFromDraft({ ...draft, automationId: current || "pending" });
    if (!parsed.ok) { setError(parsed.error); return; }
    const budget = runBudget.trim() ? Number(runBudget) : undefined;
    if (budget !== undefined && (!Number.isFinite(budget) || budget < .01 || budget > 100)) { setError("Run budget must be between $0.01 and $100."); return; }
    setError(""); setCreating(true);
    try {
      let automationId = current;
      if (!automationId) {
        const owner = { ownerSentinelId: sentinel.id, runIn: "sentinel-home" as const };
        const suggestion = presets.data?.find(item => item.id === sentinel.role)?.suggestedAutomations.find(item => item.templateId && item.trigger.kind === draft.kind);
        const made = suggestion?.templateId
          ? await createAutomation.fromTemplate(suggestion.templateId, { ownerSentinelId: sentinel.id, runIn: suggestion.runIn })
          : await createAutomation.blank(owner, { name: draft.kind === "schedule" ? "Scheduled turn" : "Pull request turn", instructions: "Wake up and do your job from your instructions. Say what you found." });
        automationId = made.id;
      }
      await createTrigger.mutateAsync({ id: sentinel.id, ...parsed.request, automationId, ...(budget !== undefined ? { runBudgetUsd: budget } : {}), ...(runModel ? { runModel } : {}) });
      onOpenChange(false); setDraft(blankTriggerDraft(automationId));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to add the trigger."); }
    finally { setCreating(false); }
  };
  const kinds = [{ value: "schedule", label: "Schedule" }, { value: "github-pr", label: "GitHub pull request" }, { value: "redteam", label: "Run watch" }];
  return <Dialog open={open} onOpenChange={next => { onOpenChange(next); if (!next) setError(""); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>Add trigger</DialogTitle></DialogHeader>
      <div className="space-y-3">
        {automations.length > 1 && !redteam && <Row label="Automation"><Select aria-label="Automation" value={current} onValueChange={value => set("automationId", value)} options={automations.map(item => ({ value: item.id, label: item.name }))} /></Row>}
        <Row label="Type"><Select aria-label="Trigger type" value={redteam ? "redteam" : draft.kind} onValueChange={value => { setRedteam(value === "redteam"); if (value !== "redteam") set("kind", value as TriggerDraft["kind"]); }} options={kinds} /></Row>
        {redteam ? <RedteamWatchFields draft={watchDraft} setDraft={setWatchDraft} /> : draft.kind === "schedule" ? <>
          <ScheduleFields draft={draft} set={set} />
        </> : <>
          <Row label="Repository" htmlFor="trigger-repo"><Input id="trigger-repo" placeholder="owner/name" value={draft.repo} onChange={event => set("repo", event.target.value)} /></Row>
          <Row label="Base branch (optional)" htmlFor="trigger-branch"><Input id="trigger-branch" value={draft.baseBranch} onChange={event => set("baseBranch", event.target.value)} /></Row>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0"><span id="trigger-comment-label" className="block text-sm">Comment on the pull request</span><span className="block text-xs text-muted-foreground-1">Posts one short summary and updates it on new commits. When off, results stay in the conversation.</span></div>
            <Switch aria-labelledby="trigger-comment-label" checked={draft.commentOnPr} onCheckedChange={value => set("commentOnPr", value)} />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0"><span id="trigger-forks-label" className="block text-sm">Include pull requests from forks</span><span className="block text-xs text-muted-foreground-1">Off: forks are skipped. On: read-only analysis of the diff, marked untrusted. Their code is never run.</span></div>
            <Switch aria-labelledby="trigger-forks-label" checked={draft.includeForks} onCheckedChange={value => set("includeForks", value)} />
          </div>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0"><span id="trigger-sarif-label" className="block text-sm">Send findings to GitHub code scanning</span><span className="block text-xs text-muted-foreground-1">Uploads each run's findings with your gh login. Off: nothing is uploaded. Pull requests from forks are never uploaded.</span></div>
            <Switch aria-labelledby="trigger-sarif-label" checked={draft.uploadSarif} onCheckedChange={value => set("uploadSarif", value)} />
          </div>
        </>}
        {!redteam && <>
        <Row label="Budget per run (USD)"><Input aria-label="Trigger run budget in USD" type="number" min="0.01" max="100" step="0.01" placeholder="Use profile cap" value={runBudget} onChange={event => setRunBudget(event.target.value)} /></Row>
        <ModelRow enabled={open} value={runModel} onChange={setRunModel} />
        <p className="text-xs text-muted-foreground-1">The lower of the profile and trigger caps applies. A model override runs in a separate conversation. New triggers stay off until reviewed.</p>
        </>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      <DialogFooter><Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button type="button" variant="secondary" disabled={creating || watches.create.isPending} onClick={() => void submit()}>{creating ? "Adding" : "Add trigger"}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
