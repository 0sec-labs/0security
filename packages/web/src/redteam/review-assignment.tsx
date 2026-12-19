import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { displayTime } from "@/lib/display-time";
import { errorText } from "@/lib/api-error";
import { useAssignment } from "./review-api";

const policies = [{ value: "quality", label: "Quality" }, { value: "safety", label: "Safety" }];
const labels = { claim: "claimed", assign: "assigned to", complete: "completed", release: "released", reopen: "reopened" };

export function ReviewAssignment({ runId, rowKey }: { runId: string; rowKey: string }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm">Review assignment</summary>
    {open && <AssignmentControls runId={runId} rowKey={rowKey} />}
  </details>;
}

function AssignmentControls({ runId, rowKey }: { runId: string; rowKey: string }) {
  const [source, setSource] = useState("case");
  const [policy, setPolicy] = useState("quality");
  const [reviewer, setReviewer] = useState("");
  const { query, change } = useAssignment(runId, rowKey, source, policy);
  const data = query.data;
  const current = data?.history.at(-1);
  const complete = current?.action === "complete";
  const busy = change.isPending;
  const reset = () => { setReviewer(""); change.reset(); };
  const error = change.error ?? query.error;
  return <div className="space-y-2 pt-2 text-sm">
    <div className="flex flex-wrap gap-2">
      <Select aria-label="Review policy" size="sm" disabled={busy} options={policies} value={policy} onValueChange={value => { reset(); setPolicy(value); }} />
      {data && data.options.length > 1 && <Select aria-label="Review source" size="sm" disabled={busy} options={data.options} value={source} onValueChange={value => { reset(); setSource(value); }} />}
    </div>
    {error && <p role="alert" className="text-destructive">{errorText(error, "Could not load assignment.")}</p>}
    <p aria-live="polite">{data ? current?.assignee ? (complete ? "Completed by " : "Assigned to ") + current.assignee : "Unassigned" : query.isLoading ? "Loading…" : null}</p>
    {data?.writable && <div className="flex flex-wrap items-center gap-2">
      {complete ? <Button size="sm" variant="outline" disabled={busy} onClick={() => change.mutate({ action: "reopen" })}>Reopen</Button> : <>
        {!current?.assignee && <Button size="sm" variant="outline" disabled={busy} onClick={() => change.mutate({ action: "claim" })}>Claim</Button>}
        {current?.assignee === data.me && <Button size="sm" variant="outline" disabled={busy} onClick={() => change.mutate({ action: "complete" })}>Complete</Button>}
        {current?.assignee && <Button size="sm" variant="ghost" disabled={busy} onClick={() => change.mutate({ action: "release" })}>Release</Button>}
        {data.team && <>
          <Input className="w-40" aria-label="Reviewer ID" placeholder="Reviewer ID" maxLength={256} disabled={busy} value={reviewer} onChange={e => setReviewer(e.target.value)} />
          <Button size="sm" variant="outline" disabled={busy || !reviewer.trim() || reviewer.trim() === current?.assignee} onClick={() => change.mutate({ action: "assign", assignee: reviewer.trim() }, { onSuccess: () => setReviewer("") })}>{current?.assignee ? "Reassign" : "Assign"}</Button>
        </>}
      </>}
    </div>}
    {data && data.history.length > 0 && <details className="text-xs text-muted-foreground-1">
      <summary className="cursor-pointer">History ({data.history.length})</summary>
      <ol>{data.history.map((event, i) => <li className="break-words py-1" key={i}>
        {event.actor} {labels[event.action]} {event.action === "assign" ? event.assignee : null} · {displayTime(event.at)} · {event.runId}
      </li>)}</ol>
    </details>}
  </div>;
}
