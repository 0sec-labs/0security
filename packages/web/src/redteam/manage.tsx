import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Pencil, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog, FormDialog } from "@/ui/components/confirm-dialog";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { ApiError, errorText } from "@/lib/api-error";
import { ImportDuplicateError, useDeleteRedteamRun, useImportRedteamRun, useLabelRedteamRun } from "./api";
import { DESCRIPTION_MAX, importFileProblem, importNotice, parseTagLines, withConfig } from "./model";
import type { RunMeta } from "./types";

/** A run's tags as small badges. Values are run content: text only. */
export function RunTags({ tags, className }: { tags: RunMeta["tags"]; className?: string }) {
  const entries = Object.entries(tags ?? {});
  if (!entries.length) return null;
  return <span className={className ?? "inline-flex flex-wrap gap-1"}>
    {entries.map(([key, value]) => <StatusBadge key={key} appearance="outline" title={`${key}=${value}`}><span className="max-w-48 truncate">{key}={value}</span></StatusBadge>)}
  </span>;
}

/** Rename: the run's description and its tags (one `key=value` per line). */
export function RenameRunButton({ run, config }: { run: RunMeta; config: string | undefined }) {
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [tagText, setTagText] = useState("");
  const label = useLabelRedteamRun(run.id, config);
  const parsed = parseTagLines(tagText);
  const problem = "error" in parsed ? parsed.error : "";
  const start = () => {
    setDescription(run.description ?? "");
    setTagText(Object.entries(run.tags ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"));
    label.reset();
    setOpen(true);
  };
  return <>
    <Button type="button" variant="outline" size="sm" onClick={start}><Pencil className="size-4" />Rename</Button>
    <FormDialog open={open} onOpenChange={setOpen} pending={label.isPending} className="sm:max-w-md rounded-md"
      title="Rename run" description="The description and tags are stored in the run file and shown in the run list and `redteam history list`."
      submitLabel={label.isPending ? "Saving…" : "Save"} submitDisabled={Boolean(problem)}
      onSubmit={event => {
        event.preventDefault();
        if ("error" in parsed) return;
        label.mutate({ description, tags: parsed.tags }, { onSuccess: () => { setOpen(false); toast({ title: "Run renamed" }); } });
      }}
      error={(problem || label.error) && <p role="alert" className="text-sm text-destructive">{problem || errorText(label.error)}</p>}>
      <label className="block space-y-2 text-sm"><span>Description</span><Input value={description} maxLength={DESCRIPTION_MAX} onChange={event => setDescription(event.target.value)} placeholder="Nightly run against staging" autoComplete="off" disabled={label.isPending} autoFocus /></label>
      <label className="block space-y-2 text-sm"><span>Tags, one key=value per line</span><Textarea value={tagText} rows={4} onChange={event => setTagText(event.target.value)} placeholder={"env=staging\nmodel=gpt-x"} spellCheck={false} disabled={label.isPending} className="font-mono text-xs" /></label>
    </FormDialog>
  </>;
}

/** Delete, after a confirmation: removes the run file and its triage, then goes back to the run list. */
export function DeleteRunButton({ run, config }: { run: RunMeta; config: string | undefined }) {
  const [open, setOpen] = useState(false);
  const remove = useDeleteRedteamRun(run.id, config);
  const navigate = useNavigate();
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => { remove.reset(); setOpen(true); }}><Trash2 className="size-4" />Delete</Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title="Delete this run?"
      description={`Run ${run.id} and its triage (status, comments) are removed from .redteam/ for good. Findings already sent stay in Findings.`}
      confirmLabel="Delete" destructive pending={remove.isPending} spinner
      error={remove.error ? <p role="alert" className="text-sm text-destructive">{errorText(remove.error)}</p> : null}
      onConfirm={() => remove.mutate(undefined, { onSuccess: () => { setOpen(false); toast({ title: "Run deleted" }); navigate(withConfig(run.kind === "attack" ? "/redteam/security" : "/evals", config)); } })} />
  </>;
}


/**
 * Import: pick a run file (from `history export`, a `redteam run`/`evals` results file, or another eval tool's results export) and store it
 * as a saved run. When the run's id is already saved, asks whether to keep both or replace the saved one.
 */
export function ImportRunButton({ config }: { config: string | undefined }) {
  const input = useRef<HTMLInputElement>(null);
  // `existing`: the same results file is already saved as that run (content match), not a run export whose id is taken.
  const [conflict, setConflict] = useState<{ text: string; name: string; message: string; existing?: string } | null>(null);
  const upload = useImportRedteamRun(config);
  const navigate = useNavigate();
  const send = (file: { text: string; name: string }, choice: { newId?: boolean; force?: boolean } = {}) => upload.mutate({ ...file, ...choice }, {
    onSuccess: run => { setConflict(null); toast(importNotice(run)); navigate(withConfig(`${run.kind === "attack" ? "/redteam/runs" : "/evals/runs"}/${run.id}`, config, run.kind === "attack" ? { workspace: "security" } : undefined)); },
    onError: error => {
      if (error instanceof ImportDuplicateError) setConflict({ ...file, message: error.message, existing: error.existing });
      else if (error instanceof ApiError && error.status === 409) setConflict({ ...file, message: error.message });
      else toast({ kind: "error", title: "Not imported", description: errorText(error, "Could not import the run.") });
    },
  });
  const choose = async (file: File) => {
    const problem = importFileProblem(file);
    if (problem) { toast({ kind: "error", title: "Not imported", description: problem }); return; }
    send({ text: await file.text(), name: file.name });
  };
  return <>
    <input ref={input} type="file" className="hidden" accept=".json,application/json" aria-label="Import a run file"
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void choose(file); }} />
    <Button type="button" variant="secondary" size="sm" disabled={upload.isPending} aria-busy={upload.isPending || undefined} onClick={() => input.current?.click()}><Upload className="size-4" />{upload.isPending ? "Importing…" : "Import run"}</Button>
    <ConfirmDialog open={conflict !== null} onOpenChange={open => { if (!open) setConflict(null); }} title={conflict?.existing ? "Already imported" : "This run is already saved"}
      description={conflict?.existing ? `This file is already imported as ${conflict.existing}. Open that run, or keep both to store a second copy.` : "Keep both stores the file under a new id. Replace overwrites the saved run with the file."}
      confirmLabel={conflict?.existing ? "Open saved run" : "Keep both"} cancelLabel="Cancel" pending={upload.isPending} spinner
      onConfirm={() => {
        if (conflict?.existing) { const id = conflict.existing; setConflict(null); navigate(withConfig(`/evals/runs/${encodeURIComponent(id)}`, config)); }
        else if (conflict) send(conflict, { newId: true });
      }}>
      <div className="flex justify-start">{conflict?.existing
        ? <Button type="button" variant="outline" size="sm" disabled={upload.isPending} onClick={() => send(conflict, { newId: true })}>Keep both</Button>
        : <Button type="button" variant="outline" size="sm" disabled={upload.isPending} onClick={() => { if (conflict) send(conflict, { force: true }); }}>Replace the saved run</Button>}</div>
    </ConfirmDialog>
  </>;
}
