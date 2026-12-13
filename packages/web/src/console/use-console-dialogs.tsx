import { useState } from "react";
import { Download } from "lucide-react";
import type { ConsolePublicExport, DesktopConsoleSession } from "@0/engine/shared";
import { SLASH_COMMANDS } from "@0/engine/shared/slash-commands";
import { useBackendApi } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { markMissionsDeleting } from "@/lib/deleting-missions";
import { VOCAB, v } from "@/lib/vocabulary";
import { CapyCopyIcon as Copy } from "@/ui/icons/capy";
import type { ConsoleWorkspace } from "@/console/use-console-workspace";

interface FeedbackResult {
  saved: boolean;
  path?: string;
  submitted: boolean;
  previewId?: string;
  preview?: { url: string; body: unknown; headers: unknown; warnings: string[] };
  error?: string;
}
type ConfirmAction = { kind: "close" | "clear" | "delete" | "delete-live" | "drain"; id: string; title: string };

function confirmationText(kind: ConfirmAction["kind"]) {
  switch (kind) {
    case "delete":
    case "delete-live":
      return { title: v("Delete {mission}?"), description: "This can't be undone.", label: "Delete" };
    case "clear":
      return { title: v("Clear this {mission}?"), description: "0 forgets the messages so far.", label: "Clear" };
    case "drain":
      return { title: "Stop all sub-agents?", description: v("The {mission} stays open."), label: "Stop" };
    case "close":
      return { title: v("Close {mission}?"), description: "Running work stops. Resume it later from history.", label: v("Close {mission}") };
  }
}

/** The mission menu and slash commands open the same dialogs in each chat pane. */
export function useConsoleDialogs({ workspace, sessionId, active, setNotice, onDeleted }: {
  workspace: ConsoleWorkspace;
  sessionId: string | undefined;
  active: boolean;
  setNotice: (notice: string) => void;
  onDeleted: (action: ConfirmAction) => void;
}) {
  const {
    closeConsoleSession, controlConsoleSession, deleteConsoleSession, deleteSavedConsoleSession,
    exportConsoleSession, webFetchJson,
  } = useBackendApi();
  const [helpOpen, setHelpOpen] = useState(false);
  const [rename, setRename] = useState<{ id: string; title: string } | null>(null);
  const openRename = (id: string, title: string) => setRename({ id, title });
  const renameValue = rename?.title ?? "";
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [exported, setExported] = useState<ConsolePublicExport | null>(null);
  const [exportKind, setExportKind] = useState<"root" | "worker">("root");
  const [copyStatus, setCopyStatus] = useState("");
  const [capOpen, setCapOpen] = useState(false);
  const [continuation, setContinuation] = useState(
    v("Continue the remaining task from the preserved {mission} and plan. Do not repeat completed work."),
  );
  const [feedback, setFeedback] = useState<FeedbackResult | null>(null);

  const confirmation = confirmationText(confirm?.kind ?? "close");
  const deleting = confirm?.kind === "delete" || confirm?.kind === "delete-live";
  const dialogError = workspace.error && (
    <p
      role="alert"
      className="rounded-[var(--radius-control)] border border-destructive/30 bg-destructive/5 p-3 text-xs leading-5 text-destructive"
    >
      {workspace.error}
    </p>
  );

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Couldn't copy. Select the text below or download it.");
    }
  };

  const openExport = async (id: string, saved = false, copy = false, addressedWorker?: string) => {
    const result = await workspace.perform(() => exportConsoleSession(id, saved, addressedWorker), id);
    if (!result) return;
    setExported(result);
    setExportKind(addressedWorker ? "worker" : "root");
    setCopyStatus("");
    if (copy) await copyText(result.text);
  };
  const download = (format: "json" | "txt") => {
    if (!exported) return;
    const blob = new Blob([format === "json" ? JSON.stringify(exported.messages, null, 2) : exported.text], {
      type: format === "json" ? "application/json" : "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `0-${VOCAB.mission.singular}-${sessionId ?? "saved"}.${format}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const postFeedback = (body: { action: "cancel" } | { action: "send"; previewId: string } | { message: string; submit: boolean }) =>
    workspace.perform(() =>
      webFetchJson<FeedbackResult>("/api/console/feedback", { method: "POST", body: JSON.stringify(body) }),
    );

  const handleFeedback = async (args: string, setDraft: (text: string) => void) => {
    if (args === "cancel") {
      const result = await postFeedback({ action: "cancel" });
      if (result) {
        setFeedback(null);
        setDraft("");
        setNotice("Feedback cancelled.");
      }
      return;
    }
    if (args === "send") {
      if (!feedback?.previewId) setNotice("Use /feedback submit <message> first.");
      else setNotice("Review your feedback in the dialog, then send it.");
      return;
    }
    const submitFeedback = args.startsWith("submit ");
    const message = submitFeedback ? args.slice(7).trim() : args;
    if (!message) {
      setNotice("Use /feedback <message> to save it, or /feedback submit <message> to send it.");
      return;
    }
    const result = await postFeedback({ message, submit: submitFeedback });
    if (result) {
      setDraft("");
      if (result.previewId) setFeedback(result);
      else setNotice(result.error ?? `Feedback saved${result.path ? ` to ${result.path}` : ""}. Nothing was sent.`);
    }
  };

  const dialogs = (
    <>
      <Dialog
        open={Boolean(rename)}
        onOpenChange={(open) => {
          if (!open) setRename(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{v("Rename {mission}")}</DialogTitle>
            <DialogDescription className="sr-only">Choose a new name.</DialogDescription>
            {dialogError}
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!rename || !renameValue.trim()) return;
              // The dialog closes at once; a failed save restores the old title and shows the error.
              void workspace.rename(rename.id, renameValue.trim());
              setRename(null);
            }}
          >
            <Input
              autoFocus
              value={renameValue}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => rename && openRename(rename.id, event.target.value)}
              maxLength={200}
              aria-invalid={!renameValue.trim() || undefined}
              aria-label={v("{Mission} name")}
            />
            {!renameValue.trim() && (
              <p role="alert" className="text-xs text-destructive">
                Enter a name to save.
              </p>
            )}
            <Button disabled={!renameValue.trim() || workspace.busy}>Save</Button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(confirm)}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirmation.title}</DialogTitle>
            <DialogDescription>{confirmation.description}</DialogDescription>
            {dialogError}
          </DialogHeader>
          <p className="text-sm font-medium">{confirm?.title}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant={deleting ? "destructive" : "default"}
              disabled={workspace.busy}
              onClick={() => {
                if (!confirm) return;
                const action = confirm;
                if (deleting)
                  markMissionsDeleting(action.id, workspace.sessions.find((item) => item.id === action.id)?.savedId);
                void workspace
                  .perform(async () => {
                    if (action.kind === "delete-live") return deleteConsoleSession(action.id);
                    if (action.kind === "delete") return deleteSavedConsoleSession(action.id);
                    if (action.kind === "close") return closeConsoleSession(action.id);
                    return controlConsoleSession(action.id, action.kind === "drain" ? "workers/stop" : "clear");
                  }, action.id, undefined, deleting)
                  .then((result) => {
                    if (!result) return;
                    setConfirm(null);
                    if (action.kind === "clear") workspace.setRootDraft("");
                    if (deleting) onDeleted(action);
                  });
              }}
            >
              {confirmation.label}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(exported)}
        onOpenChange={(open) => {
          if (!open) setExported(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              {exportKind === "worker" ? v("Export sub-agent {mission}") : v("Export {mission}")}
            </DialogTitle>
            <DialogDescription>May contain sensitive data. Check before sharing.</DialogDescription>
            {dialogError}
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => { if (exported) void copyText(exported.text); }}
            >
              <Copy className="size-3" />
              Copy
            </Button>
            <Button variant="outline" size="sm" onClick={() => download("json")}>
              <Download className="size-3" />
              JSON
            </Button>
            <Button variant="outline" size="sm" onClick={() => download("txt")}>
              <Download className="size-3" />
              Text
            </Button>
          </div>
          {copyStatus && (
            <p role="status" className="text-xs text-muted-foreground">
              {copyStatus}
            </p>
          )}
          <Textarea
            className="h-[45dvh] w-full resize-none rounded-[var(--radius-control)] border border-border bg-muted/20 p-3 font-mono text-xs leading-5"
            readOnly
            value={exported?.text ?? ""}
            aria-label={v("{Mission} text")}
          />
        </DialogContent>
      </Dialog>
      <Dialog open={capOpen} onOpenChange={setCapOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Keep going</DialogTitle>
            <DialogDescription>0 hit its output limit. Tell it what's left to do.</DialogDescription>
            {dialogError}
          </DialogHeader>
          <Textarea
            className="min-h-28 rounded-[var(--radius-control)] border border-border bg-background p-3 text-sm"
            value={continuation}
            onChange={(event) => setContinuation(event.target.value)}
            aria-label="What's left to do"
          />
          <Button
            disabled={workspace.busy || !continuation.trim() || Boolean(active)}
            onClick={() => {
              if (!sessionId) return;
              void workspace
                .perform(() =>
                  webFetchJson<{ session: DesktopConsoleSession }>(
                    `/api/console/sessions/${encodeURIComponent(sessionId)}/continue`,
                    { method: "POST", body: JSON.stringify({ text: continuation.trim() }) },
                  ),
                )
                .then((result) => {
                  if (result) setCapOpen(false);
                });
            }}
          >
            Continue
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(feedback?.previewId)}
        onOpenChange={(open) => {
          if (!open) {
            void postFeedback({ action: "cancel" });
            setFeedback(null);
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-auto">
          <DialogHeader>
            <DialogTitle>Send feedback?</DialogTitle>
            <DialogDescription>Nothing has been sent yet. This is exactly what will be sent.</DialogDescription>
            {dialogError}
          </DialogHeader>
          <pre className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words text-xs">
            {JSON.stringify(feedback?.preview, null, 2)}
          </pre>
          <Button
            disabled={workspace.busy}
            onClick={() => {
              if (!feedback?.previewId) return;
              void postFeedback({ action: "send", previewId: feedback.previewId })
                .then((result) => {
                  if (result) {
                    setFeedback(null);
                    setNotice(
                      result.error ?? (result.submitted ? "Feedback sent. Thank you!" : "Feedback wasn't sent."),
                    );
                  }
                });
            }}
          >
            Send feedback
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
        <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Commands</DialogTitle>
            {dialogError}
          </DialogHeader>
          <div className="space-y-2">
            {SLASH_COMMANDS.map((command) => (
              <Button
                variant="outline"
                key={command.name}
                className="h-auto w-full flex-col items-start whitespace-normal p-3 text-left"
                onClick={() => {
                  workspace.setDraft(`/${command.name}${command.usage && /[<\[]/.test(command.usage) ? " " : ""}`);
                  setHelpOpen(false);
                }}
              >
                <span className="font-mono text-xs">/{command.name}</span>
                <span className="mt-1 text-xs leading-5 text-muted-foreground">{v(command.description)}</span>
                {command.cli && <span className="font-mono text-[11px] text-muted-foreground">0 {command.cli}</span>}
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );

  return { dialogs, openRename, openExport, setConfirm, setHelpOpen, setCapOpen, handleFeedback };
}
