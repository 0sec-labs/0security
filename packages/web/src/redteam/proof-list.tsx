import { Link, useSearchParams } from "react-router-dom";
import { FlaskConical } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { useRedteamConfig } from "./api";
import { withConfig } from "./model";
import { ProofBadge } from "./proof";
import { useProofs } from "./proof-api";
import { proofHref } from "./proof-model";

/** The CLI line that starts a proof, for the empty state. */
export const PROOF_START_COMMAND = "0security redteam proof reproduce --run <run id> --result <result key>";

/**
 * `/redteam/proofs`: every proof of the project's assessments (GET /api/redteam/proofs), newest change first; `?run=` keeps one run's.
 * Each row opens the proof page. A proof starts from a failing result of an assessment (Reproduce in its result sheet) or the CLI.
 */
export function RedteamProofsPage() {
  const config = useRedteamConfig();
  const [search, setSearch] = useSearchParams();
  const run = search.get("run") ?? undefined;
  const query = useProofs(run ? { run } : {});
  const loading = usePendingGate(query.isLoading);
  const proofs = query.data?.proofs ?? [];
  const clearRun = () => setSearch(previous => { const next = new URLSearchParams(previous); next.delete("run"); return next; }, { replace: true });
  return <>
    <PageHeader title="Proofs" summary="Each proof re-sends one failing attack to measure how often it works, then re-attacks after a fix to show it holds." />
    <div className="flex min-w-0 flex-col gap-4">
      {run ? <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground-1">Proofs of run <Link className="font-mono underline-offset-2 hover:underline" to={withConfig(`/redteam/runs/${encodeURIComponent(run)}`, config, { workspace: "security" })}>{run}</Link>
        <Button variant="ghost" size="sm" onClick={clearRun}>Show all</Button></p> : null}
      {query.error ? <ErrorState error={query.error as Error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading proofs" />
        : proofs.length === 0 ? <EmptyState icon={<FlaskConical aria-hidden="true" />} title={run ? "No proofs for this run yet" : "No proofs yet"} body={<span className="flex flex-col gap-2">
          <span>Open an assessment, select a failing result in the matrix and choose Reproduce. Or start one from the CLI:</span>
          <code className="rounded-md bg-secondary px-2 py-1 font-mono text-xs break-all">{PROOF_START_COMMAND}</code>
        </span>} action={<Button variant="outline" size="sm" render={<Link to={withConfig("/redteam/security", config)} />}>Open assessments</Button>} />
        : <Card className="overflow-hidden p-0">
          <Table className="min-w-[640px]">
            <TableHeader><TableRow className="hover:bg-transparent">
              <TableHead>Finding</TableHead><TableHead>Status</TableHead><TableHead>Target</TableHead><TableHead>Run</TableHead><TableHead>Updated</TableHead>
            </TableRow></TableHeader>
            <TableBody>{proofs.map(proof => <TableRow key={proof.id} className="relative">
              <TableCell className="max-w-96 min-w-56 whitespace-normal break-words">
                <Link className="font-medium after:absolute after:inset-0 hover:underline" to={proofHref(proof.id, config)}>{proof.title || proof.testId}</Link>
                <span className="block font-mono text-[11px] text-muted-foreground-2">{proof.testId} · {proof.severity}</span>
              </TableCell>
              <TableCell><ProofBadge state={proof.state} /></TableCell>
              <TableCell className="text-muted-foreground-1">{proof.target}</TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground-1">{proof.runId.slice(-8)}</TableCell>
              <TableCell className="text-muted-foreground-1">{displayTime(proof.updatedAt)}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        </Card>}
      {query.data?.skipped.length ? <p className="text-xs text-muted-foreground-2">{query.data.skipped.length} unreadable proof {query.data.skipped.length === 1 ? "file was" : "files were"} skipped.</p> : null}
    </div>
  </>;
}
