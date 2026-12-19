import { VerdictBadge } from "./components";
import type { ProductionSessionView } from "./types";

export function SessionScores({ sessions }: { sessions: ProductionSessionView }) {
  const { windows, project, revision, pendingTraces, excludedTraces } = sessions;
  const passed = windows.filter(window => window.status === "pass").length;
  return <details className="min-w-0 rounded-md border border-border-1 px-3 text-sm">
    <summary className="cursor-pointer py-2 font-medium">Sessions <span className="ml-2 text-xs text-muted-foreground-1">
      {windows.length ? `${passed}/${windows.length} passed` : "None scored"}
      {pendingTraces > 0 && ` · ${pendingTraces} pending traces`}
    </span></summary>
    <p className="break-all pb-2 text-xs text-muted-foreground-1">{project} · Policy {revision}{excludedTraces > 0 && ` · ${excludedTraces} excluded traces`}</p>
    {windows.map(window => <details key={window.id} className="border-t border-border-1 py-2">
      <summary className="cursor-pointer text-xs">
        <span className="mr-2 font-mono" title={window.id}>{window.id.slice(0, 12)}</span>
        <VerdictBadge kind="eval" verdict={window.status} />
        <span className="ml-2 text-muted-foreground-1">{window.passed}/{window.traceIds.length} turns passed</span>
      </summary>
      <ol aria-label="Trace IDs in session order" className="mt-2 list-decimal pl-6 font-mono text-xs">
        {window.traceIds.map(id => <li className="break-all" key={id}>{id}</li>)}
      </ol>
    </details>)}
  </details>;
}
