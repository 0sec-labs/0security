import { useState } from "react";
import { FileCode2 } from "lucide-react";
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

/** "View config" in the run header: opens the run's config snapshot. */
export function ConfigButton({ run }: { run: RunView }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}><FileCode2 className="size-4" />View config</Button>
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
