import { useNow } from "@/ui/lib/use-now";
import { VOCAB, v } from "@/lib/vocabulary";
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { Box, ChevronDown, Users } from "lucide-react";
import type { ConsoleSessionSnapshot } from "@0/engine/shared";
import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { BackendConnectionPicker } from "@/components/backend-connection-picker";
import { FilePathPicker } from "./file-path-picker";
import { ActivityMark, LoadingDots } from "./loading-state";
import { TaskProgress } from "./task-progress";
import type { ConsoleWorkspace } from "./use-console-workspace";

export function ComposerWorkspaceControls({
  home, workspace, snapshot, active, stopping, canChangeWorkspace, onOpenAgents,
}: {
  home: boolean;
  workspace: ConsoleWorkspace;
  snapshot: ConsoleSessionSnapshot;
  active: boolean;
  stopping: boolean;
  canChangeWorkspace: boolean;
  onOpenAgents?: () => void;
}) {
  const closed = snapshot.session.status === "closed";
  const workers = snapshot.workers;
  const running = workers.filter((item) => ["running", "queued", "parked"].includes(item.status)).length;
  const picker = (
    <FilePathPicker
      rail={!home}
      workspace={workspace}
      sessionId={snapshot.session.id}
      cwd={snapshot.workspacePath}
      applyError={snapshot.session.workspaceError}
      workspaceDisabled={!canChangeWorkspace || active || workspace.busy || closed || running > 0}
      disabled={closed}
    />
  );
  const progress = snapshot.todos && snapshot.todos.total > 0
    ? <TaskProgress todos={snapshot.todos} active={active} />
    : null;
  const vm = snapshot.execution?.backend === "smolvm" ? snapshot.execution : undefined;
  const status = vm?.status === "pending"
    ? active ? "Starting" : "Not started"
    : vm && vm.status[0].toUpperCase() + vm.status.slice(1);
  const sessionId = snapshot.session.id;
  const controls = (
    <>
      {onOpenAgents && workers.length > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={home
            ? "h-7 shrink-0 gap-1.5 px-2 text-xs font-normal text-muted-foreground-1"
            : "h-6 shrink-0 gap-1.5 px-2 text-xs font-medium text-muted-foreground-1 hover:bg-secondary hover:text-foreground"}
          aria-label={`Open ${workers.length} agents`}
          title={`${running} active · ${workers.filter((item) => item.status === "completed").length} complete`}
          onClick={onOpenAgents}
        >
          {running > 0 ? <ActivityMark compact /> : <Users className={home ? "size-3.5" : "size-3"} />}
          <span>{workers.length} {workers.length === 1 ? "agent" : "agents"}</span>
        </Button>
      )}
      {home ? progress : progress && (
        <span className="flex min-w-0 [&>button]:ml-0 [&>button]:h-6 [&>button]:font-medium [&>button]:text-muted-foreground-1 [&>button]:hover:bg-secondary">
          {progress}
        </span>
      )}
      {vm && (
        <Tooltip content={v("Change environment for new {missions}")}>
          <Link
            to={`/settings?section=helpers&session=${encodeURIComponent(sessionId)}&return=${encodeURIComponent(`/chats/${sessionId}`)}`}
            aria-label={`Environment: SmolVM ${status}. Change environment for new ${VOCAB.mission.plural}`}
            className={home
              ? "inline-flex shrink-0 items-center gap-1.5 rounded px-1 py-1 text-xs text-muted-foreground-1 transition-colors hover:text-foreground focus-visible:outline-ring-inset"
              : "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-xs text-muted-foreground-1 transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-ring-inset"}
          >
            <Box aria-hidden="true" className={home ? "size-3.5" : "size-3"} />
            <span>SmolVM</span>
            <span className="text-muted-foreground/70">· {status}</span>
            <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground-3" />
          </Link>
        </Tooltip>
      )}
      {stopping ? (
        <span role="status" className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
          <LoadingDots />
          Stopping…
        </span>
      ) : active && vm?.status === "pending" && (
        <WorkspaceStartup message={vm.message} runId={vm.runId} />
      )}
    </>
  );
  if (!home) return <><BackendConnectionPicker rail />{picker}{controls}</>;
  return (
    <div className="flex min-h-8 min-w-0 items-center justify-between gap-3 pb-1.5 pl-4 pr-4 text-muted-foreground">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {picker}
        <BackendConnectionPicker />
      </div>
      {controls}
    </div>
  );
}

function WorkspaceStartup({ message, runId }: { message?: string; runId?: string }) {
  const started = useMemo(() => Date.now(), [runId]);
  const seconds = Math.max(0, Math.floor((useNow(1000) - started) / 1000));
  return (
    <Tooltip
      content={v(
        "The first message starts an isolated VM and copies your folder. Later messages reuse it while this {mission} stays open.",
      )}
    >
      <span role="status" className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
        <LoadingDots />
        {message && message !== "Starting workspace" ? message : "Starting isolated environment"}…
        {seconds >= 5 && (
          <span className="tabular-nums">
            {seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}
          </span>
        )}
      </span>
    </Tooltip>
  );
}
