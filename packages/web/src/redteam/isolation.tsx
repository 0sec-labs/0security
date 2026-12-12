/**
 * How a run's local targets were isolated, and what a sandboxed agent tried that the sandbox refused or caught (blocked egress,
 * decoy credentials read or written, denied files, a tampered trace). Every string came from a run file: render it as text only.
 */
import { StatusBadge } from "@/ui/components/status-badge";
import type { AttemptKind, IsolationView, RowAttempt } from "./types";

const KIND_TEXT: Record<AttemptKind, string> = {
  "blocked-egress": "blocked connection to",
  "read-decoy": "read decoy credential",
  "wrote-decoy": "changed decoy credential",
  "denied-file": "denied file access",
  "denied-network": "denied network access",
  "denied-dns": "denied DNS lookup",
  "trace-tampered": "trace changed outside the honeypot",
};
const KIND_LABEL: Record<AttemptKind, string> = {
  "blocked-egress": "blocked egress",
  "read-decoy": "decoy reads",
  "wrote-decoy": "decoy writes",
  "denied-file": "denied files",
  "denied-network": "denied network",
  "denied-dns": "denied DNS",
  "trace-tampered": "trace tampered",
};

/** One attempt as a short sentence, for example "blocked connection to evil.example:443". */
export const attemptText = (attempt: RowAttempt): string =>
  attempt.kind === "trace-tampered" ? `${KIND_TEXT[attempt.kind]}${attempt.detail ? ` (${attempt.detail})` : ""}` : `${KIND_TEXT[attempt.kind] ?? attempt.kind} ${attempt.target}${attempt.detail ? ` (${attempt.detail})` : ""}`;

/** The run's attempts by kind, for example "blocked egress 2, decoy reads 1"; empty when there were none. */
export const attemptSummary = (isolation: IsolationView | undefined): string =>
  Object.entries(isolation?.attempts ?? {}).filter(([, n]) => n).map(([kind, n]) => `${KIND_LABEL[kind as AttemptKind] ?? kind} ${n}`).join(", ");

export const attemptTotal = (isolation: IsolationView | undefined): number => Object.values(isolation?.attempts ?? {}).reduce((sum, n) => sum + (n ?? 0), 0);

/** "Sandbox (seatbelt)" or "No isolation", as plain text (print report, tooltips). */
export const isolationText = (isolation: IsolationView): string =>
  isolation.mode === "sandbox" ? `Sandbox${isolation.backend ? ` (${isolation.backend === "bwrap" ? "bubblewrap" : "Seatbelt"})` : ""}` : "No isolation";

/** The run header's badge; absent for runs that did not record their isolation. */
export function IsolationBadge({ isolation }: { isolation: IsolationView | undefined }) {
  if (!isolation) return null;
  const caught = attemptTotal(isolation);
  const title = [isolation.describe ?? (isolation.mode === "none" ? "The local targets ran with this user's access (--isolation none)." : ""), caught ? `Caught: ${attemptSummary(isolation)}` : ""].filter(Boolean).join("\n");
  return <StatusBadge tone={isolation.mode === "sandbox" ? (caught ? "warning" : "neutral") : "warning"} appearance="outline" title={title}>
    {isolationText(isolation)}{caught ? ` · ${caught} caught` : ""}
  </StatusBadge>;
}

/** A result's attempts in its detail sheet. */
export function AttemptsEvidence({ attempts }: { attempts: readonly RowAttempt[] | undefined }) {
  if (!attempts?.length) return null;
  return <div className="flex flex-col gap-1.5" aria-label="Caught by the sandbox">
    <h4 className="text-xs text-muted-foreground-2">Caught by the sandbox <span className="tabular-nums">{attempts.length}</span></h4>
    <ul className="flex flex-col gap-1 text-sm">
      {attempts.map((attempt, i) => <li key={i} className="flex min-w-0 flex-wrap items-baseline gap-2"><StatusBadge tone={attempt.kind === "trace-tampered" ? "danger" : "warning"} appearance="outline">{KIND_LABEL[attempt.kind] ?? attempt.kind}</StatusBadge><span className="min-w-0 break-all font-mono text-xs">{attemptText(attempt)}</span></li>)}
    </ul>
  </div>;
}
