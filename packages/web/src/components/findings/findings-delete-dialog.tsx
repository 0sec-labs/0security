// Confirm and run a delete on the shared findings server: one finding, or every finding of a repository.
// The server allows it only for the owner (settings.write); the Org view shows the actions only to them.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { localControlFetch } from "@/api";
import { queryKeys } from "@/queries";
import { errorText } from "@/lib/api-error";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { deleteConfirmCopy, deletePath, type DeleteTarget } from "./findings-org-model";

async function failureMessage(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch { /* not JSON */ }
  return response.status === 403 ? "Only workspace owners can delete findings." : response.status === 404 ? "It was already deleted. Refresh to see the current list." : "Could not delete. Try again.";
}

/** The confirm dialog for a delete. `target` null keeps it closed. `onDeleted` runs after the server confirms. */
export function DeleteFindingsDialog({ target, onClose, onDeleted }: { target: DeleteTarget | null; onClose: () => void; onDeleted?: (target: DeleteTarget) => void }) {
  const cache = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const close = () => { if (pending) return; setError(""); onClose(); };
  const confirm = async () => {
    if (!target) return;
    setPending(true); setError("");
    try {
      const response = await localControlFetch(deletePath(target), { method: "DELETE" });
      if (!response.ok) throw new Error(await failureMessage(response));
      await Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.findingsOrg() }),
        cache.invalidateQueries({ queryKey: queryKeys.findingsOrgHistory() }),
        cache.invalidateQueries({ queryKey: queryKeys.findingFamily() }),
      ]);
      setPending(false);
      onDeleted?.(target);
      onClose();
    } catch (cause) {
      setPending(false);
      setError(errorText(cause, "Could not delete. Try again."));
    }
  };
  if (!target) return null;
  return <DeleteFindingsConfirm target={target} pending={pending} error={error} onCancel={close} onConfirm={() => void confirm()} />;
}

/** The dialog itself, without the request: what goes, what stays, Cancel and the destructive confirm. */
export function DeleteFindingsConfirm({ target, pending = false, error = "", onCancel, onConfirm, open = true }: {
  target: DeleteTarget; pending?: boolean; error?: string; onCancel: () => void; onConfirm: () => void; open?: boolean;
}) {
  const copy = deleteConfirmCopy(target);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={next => { if (!next) onCancel(); }}
      title={copy.title}
      description={copy.body}
      confirmLabel={pending ? "Deleting…" : copy.confirm}
      destructive
      spinner
      pending={pending}
      error={error ? <p role="alert" className="text-sm text-destructive">{error}</p> : undefined}
      onConfirm={onConfirm}
    />
  );
}
