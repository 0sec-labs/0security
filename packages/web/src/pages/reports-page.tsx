import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { Link } from "react-router-dom";
import { useBackendApi } from "@/api";
import { SeverityIcon } from "@/components/findings/finding-icons";
import { PageHeader } from "@/components/page-shell";
import { ReportExportControl } from "@/components/report-export-control";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { SEVERITY_LABELS, SEVERITY_ORDER, severityCounts } from "@/console/panel/views/findings-model";
import { displayTime } from "@/lib/display-time";
import { pollInterval } from "@/lib/polling";
import { queryKeys } from "@/queries";
import { StatusBadge } from "@/ui/components/status-badge";
import { findingsExportPath, scanReports } from "./reports-model";

export function ReportsPage() {
  const { client, getDashboard } = useBackendApi();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: queryKeys.dashboard(client.backendId),
    queryFn: getDashboard,
    refetchInterval: query => pollInterval(query.state.data?.scans.some(scan => scan.status === "running") ?? false, 5000, 30_000),
  });
  const groups = data?.groups ?? [];
  const counts = severityCounts(groups);
  const selection = findingsExportPath(groups);
  const reports = scanReports(data?.scans ?? []);
  return <>
    <PageHeader title="Reports" summary="Download findings or an individual scan as PDF, HTML, Markdown, JSON or SARIF." />
    {error && <ErrorState error={error} onRetry={() => void refetch()} />}
    {isLoading && <LoadingState label="Reports" />}
    {data && !groups.length && !reports.length && <EmptyState icon={<FileText />} title="No reports yet" body="Reports appear here when a scan is recorded on this environment." />}
    {groups.length > 0 && <section aria-label="Findings summary" className="space-y-4 rounded-(--radius-card) border-[0.5px] border-border-1 bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">{groups.length} unique {groups.length === 1 ? "finding" : "findings"}</h2>
          <p className="text-xs text-muted-foreground-1">Latest occurrence of each finding across scans.</p>
        </div>
        {selection && <ReportExportControl label="Export findings" path={selection} />}
      </div>
      <dl className="grid grid-cols-3 gap-3 sm:grid-cols-5">
        {SEVERITY_ORDER.map(level => <div key={level}>
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground-1"><SeverityIcon severity={level} />{SEVERITY_LABELS[level]}</dt>
          <dd className="mt-1 text-xl font-medium tabular-nums">{counts[level]}</dd>
        </div>)}
      </dl>
      <Link to="/findings" className="block text-xs font-medium hover:underline">{selection ? "View findings" : "Select a smaller set in Findings to export"}</Link>
    </section>}
    {reports.length > 0 && <section aria-label="Scan reports" className="space-y-2">
      <h2 className="text-sm font-medium">Scan reports</h2>
      <ul className="divide-y divide-border-1 rounded-(--radius-card) border-[0.5px] border-border-1 bg-card">
        {reports.map(({ scan, path }) => <li key={scan.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="min-w-0 truncate text-sm font-medium" title={scan.target}>{scan.target || scan.id}</h3>
              <StatusBadge dot tone={scan.status === "failed" ? "danger" : scan.status === "running" ? "info" : "neutral"}>{scan.status}</StatusBadge>
              {scan.ciImport && <StatusBadge tone="warning">Unverified CI import</StatusBadge>}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground-1">
              <time dateTime={scan.startedAt}>{displayTime(scan.startedAt)}</time>
              <span>{scan.summary.totalFindings} {scan.summary.totalFindings === 1 ? "finding" : "findings"}</span>
              {SEVERITY_ORDER.filter(level => scan.summary[level] > 0).map(level =>
                <span key={level} className="inline-flex items-center gap-1"><SeverityIcon severity={level} />{scan.summary[level]}</span>)}
            </div>
          </div>
          <ReportExportControl path={path} />
        </li>)}
      </ul>
    </section>}
  </>;
}
