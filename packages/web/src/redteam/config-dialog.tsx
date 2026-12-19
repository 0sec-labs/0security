import { useState } from "react";
import { FileCode2 } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CopyButton } from "@/console/panel/views/evidence";
import { TextBlock } from "./components";
import type { RunView } from "./types";

/** The dialog's body: the snapshot as YAML text with a copy button, or a note for runs saved before snapshots. */
export function ConfigSnapshot({ run }: { run: Pick<RunView, "configYaml" | "configFile" | "configHash"> }) {
  if (!run.configYaml) return <p className="text-sm text-muted-foreground-1">This run has no config snapshot. Runs saved before snapshots were added keep only the config file name and hash.</p>;
  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center justify-between gap-2">
      <span className="truncate font-mono text-xs text-muted-foreground-2" title={run.configHash}>{run.configFile || "config"} · sha256 {run.configHash.slice(0, 12)}</span>
      <CopyButton text={run.configYaml} label="config" />
    </div>
    <TextBlock className="max-h-[60vh]">{run.configYaml}</TextBlock>
    <p className="text-xs text-muted-foreground-2">The settings this run read, without comments. The file holds names of environment variables, never their values; values under secret-looking keys are masked.</p>
  </div>;
}

/** Only the server-masked snapshot can seed a draft. Never read the original file or submit edited YAML. */
function DuplicateEvaluation({ snapshot }: { snapshot: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(snapshot);
  const download = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([draft], { type: "application/yaml" }));
    link.download = "evaluation-draft.yaml";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>Duplicate evaluation</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Evaluation draft</DialogTitle>
          <DialogDescription>This copy stays in this tab until you leave the run. Check masked values and file paths before using it.</DialogDescription>
        </DialogHeader>
        <Textarea aria-label="Draft YAML" className="h-[45vh] field-sizing-fixed font-mono text-xs md:text-xs" spellCheck={false}
          value={draft} onChange={event => setDraft(event.target.value)} />
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Close</Button>
          <Button type="button" size="sm" onClick={download} disabled={!draft.trim()}>Download YAML</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

/** "View config" in the run header: opens the run's config snapshot. */
export function ConfigButton({ run }: { run: RunView }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}><FileCode2 className="size-4" />View config</Button>
    {run.kind === "eval" && run.configYaml?.trim() && (
      /# \(clipped at \d+ characters\)\s*$/.test(run.configYaml)
        ? <span className="text-xs text-muted-foreground-1">Snapshot truncated. Duplication unavailable.</span>
        : <DuplicateEvaluation key={run.id} snapshot={run.configYaml} />
    )}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Run config</DialogTitle>
          <DialogDescription>The redteam.yaml snapshot stored with run {run.id}.</DialogDescription>
        </DialogHeader>
        <ConfigSnapshot run={run} />
      </DialogContent>
    </Dialog>
  </>;
}
