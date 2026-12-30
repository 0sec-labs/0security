import { useMemo } from "react";
import { Link } from "react-router-dom";
import { History, RefreshCw } from "lucide-react";
import { findingPath } from "@/components/findings/findings-model";
import { PageHeader } from "@/components/page-shell";
import { StatusBadge } from "@/ui/components/status-badge";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Button } from "@/components/ui/button";
import { useFindingsQueries } from "@/console/panel/views/use-chat-findings";
import { displayTime } from "@/lib/display-time";
import { v } from "@/lib/vocabulary";
import { runHistory } from "./runs-model";

export function RunsPage() {
  const { runs, dashboard } = useFindingsQueries(true);
  const rows = useMemo(() => runHistory(runs.data ?? [], dashboard.data?.groups), [runs.data, dashboard.data]);
  const refresh = () => { void runs.refetch(); void dashboard.refetch(); };
  return (
    <>
      <PageHeader
        title="Runs"
        summary="Scans and workflows on this environment, including runs without findings."
        actions={
          <Button variant="outline" size="sm" onClick={refresh} disabled={runs.isFetching || dashboard.isFetching}>
            <RefreshCw aria-hidden="true" className="size-3.5" /> Refresh
          </Button>
        }
      />
      <div className="space-y-3">
        {runs.error && <ErrorState error={runs.error} onRetry={refresh} />}
        {runs.isLoading ? <LoadingState label="Runs" /> : !rows.length ? (
          !runs.error && <EmptyState icon={<History />} title="No runs yet" />
        ) : (
          <>
            {dashboard.error && <p role="status" className="text-sm text-muted-foreground-1">Finding counts could not be refreshed.</p>}
            <ul className="divide-y divide-border-1 border-y border-border-1">
              {rows.map(({ run, findings, thread }) => (
                <li key={run.id} className="space-y-1 py-2.5 text-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="break-words font-medium">{run.title || run.target || run.id}</h2>
                      {run.title && run.target && run.target !== run.title && <p className="break-words text-muted-foreground-1">{run.target}</p>}
                    </div>
                    <StatusBadge className="shrink-0 capitalize" tone={run.status === "failed" ? "danger" : run.status === "running" ? "info" : "neutral"}>{run.status.replaceAll("_", " ")}</StatusBadge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground-1">
                    <span>{run.kind === "workflow" ? "Workflow" : "Scan"}</span>
                    <time dateTime={run.createdAt}>Started {displayTime(run.createdAt)}</time>
                    {run.updatedAt !== run.createdAt && <time dateTime={run.updatedAt}>Updated {displayTime(run.updatedAt)}</time>}
                    {!findings?.length && <span>{findings ? "No linked findings" : dashboard.isLoading ? "Loading findings…" : "Findings unavailable"}</span>}
                    {thread && <Link className="text-foreground hover:underline" to={thread}>{v("Open {mission}")}</Link>}
                  </div>
                  {findings && findings.length > 0 && (
                    <details>
                      <summary className="cursor-pointer text-xs font-medium">{findings.length} linked {findings.length === 1 ? "finding" : "findings"}</summary>
                      <ul className="mt-2 space-y-1 pl-4">
                        {findings.map(({ fingerprint, latest }) => (
                          <li key={fingerprint}><Link className="break-words hover:underline" to={findingPath(fingerprint)}>{latest.title}</Link></li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </>
  );
}
