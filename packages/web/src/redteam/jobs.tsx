import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ListRestart, Play, RotateCcw, StepForward, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { ApiError, errorText } from "@/lib/api-error";
import { WithReason } from "./components";
import { withConfig } from "./model";
import { elapsed, JOB_LABEL, JOB_TONE, jobDone, jobRunHref, rerunBlocked, rerunLabel, useCancelRedteamJob, useRedteamJobs, useRedteamJobStream, useStartRedteamJob, type JobKind, type JobView, type Rerun } from "./jobs-api";

/** Starts a job and reports a refusal as a toast; resolves to the job, or undefined when it did not start. */
export function useStartJob() {
  const start = useStartRedteamJob();
  const run = (config: string | undefined, kind: JobKind, unsafeNoIsolation = false, rerun: Rerun = {}): Promise<JobView | undefined> =>
    start.mutateAsync({
      ...(config ? { config } : {}), kind, ...(unsafeNoIsolation ? { unsafeNoIsolation: true } : {}),
      ...(rerun.suggestFromRun ? { suggestFromRun: rerun.suggestFromRun } : {}),
      ...(rerun.suggestPrompts ? { suggestPrompts: rerun.suggestPrompts } : {}),
      ...(rerun.onlyFailed ? { onlyFailed: rerun.onlyFailed } : {}), ...(rerun.resume ? { resume: rerun.resume } : {}), ...(rerun.proof ? { proof: rerun.proof } : {}),
    }).catch((error: unknown) => {
      toast({ kind: error instanceof ApiError && error.status === 409 ? "info" : "error", title: "Not started", description: errorText(error, "Could not start the job.") });
      return undefined;
    });
  return { run, pending: start.isPending };
}

/** Header and empty-state action: runs `?config=` (evals when the config has an evals block). */
export function RunButton({ config, security, variant = "accent", size = "sm" }: { config: string | undefined; security?: boolean; variant?: "accent" | "secondary" | "outline"; size?: "sm" | "default" }) {
  const jobs = useRedteamJobs(config);
  const { run, pending } = useStartJob();
  const offered = jobs.data?.config;
  const busy = Boolean(offered && jobs.data?.jobs.some(job => job.status === "running" && sameConfig(job.config, offered.path)));
  if (security !== undefined && (!offered || (offered.kind !== "evals") !== security)) return null;
  if (offered && !offered.exists) return null;
  const kind = offered?.kind ?? "run";
  return <Button variant={variant} size={size} disabled={!offered || pending || busy} onClick={() => void run(config, kind)}>
    <Play aria-hidden="true" />{busy ? "Running" : kind === "evals" ? "Run evals" : "Run"}
  </Button>;
}

/**
 * Starts the same config again and opens the page where the job is shown live. `kind` traces (a production trace run) re-scores with
 * `redteam traces score --pull` and is only offered when the config pulls from a trace store; otherwise the button says why it is off.
 */
export function RerunButton({ config, kind }: { config: string | undefined; kind?: JobKind | "attack" | "eval" }) {
  const navigate = useNavigate();
  const jobs = useRedteamJobs(config);
  const { run, pending } = useStartJob();
  const chosen: JobKind | undefined = kind === "eval" ? "evals" : kind === "attack" ? "run" : kind ?? jobs.data?.config.kind;
  const blocked = chosen === "traces" && jobs.data ? rerunBlocked(chosen, jobs.data.config) : undefined;
  const page = chosen === "evals" ? "/redteam" : chosen === "traces" ? "/redteam/traces" : "/redteam/security";
  return <WithReason reason={blocked}><Button variant="secondary" size="sm" disabled={!chosen || pending || jobs.data?.config.exists === false || Boolean(blocked)} onClick={() => {
    if (!chosen) return;
    void run(config, chosen).then(job => { if (job) navigate(withConfig(page, config)); });
  }}><RotateCcw aria-hidden="true" />{chosen === "traces" ? "Re-score" : "Re-run"}</Button></WithReason>;
}

/** Re-runs only the tests that failed or were inconclusive in `runId` (`--only-failed`), then opens the runs page. Attack runs only. */
export function RerunFailedButton({ config, runId }: { config: string | undefined; runId: string }) {
  return <RerunJobButton config={config} rerun={{ onlyFailed: runId }} icon={<ListRestart aria-hidden="true" />} label="Re-run failed" />;
}

/** Continues `runId` where its budget or a cancel stopped it (`--resume`); shown only when `stopped`. Attack runs only. */
export function ResumeButton({ config, runId, stopped }: { config: string | undefined; runId: string; stopped: boolean }) {
  if (!stopped) return null;
  return <RerunJobButton config={config} rerun={{ resume: runId }} icon={<StepForward aria-hidden="true" />} label="Resume" />;
}

function RerunJobButton({ config, rerun, icon, label }: { config: string | undefined; rerun: Rerun; icon: ReactNode; label: string }) {
  const navigate = useNavigate();
  const jobs = useRedteamJobs(config);
  const { run, pending } = useStartJob();
  const offered = jobs.data?.config;
  const busy = Boolean(offered && jobs.data?.jobs.some(job => job.status === "running" && sameConfig(job.config, offered.path)));
  return <Button variant="secondary" size="sm" disabled={!offered?.exists || offered.kind !== "run" || pending || busy} onClick={() => {
    void run(config, "run", false, rerun).then(job => { if (job) navigate(withConfig("/redteam/security", config)); });
  }}>{icon}{label}</Button>;
}

const sameConfig = (relative: string, absolute: string): boolean => absolute === relative || absolute.endsWith(`/${relative}`) || absolute.endsWith(`\\${relative}`);

/** Running jobs, and the ones that ended while this page was open, each live. `traces`: only production trace jobs; `sameConfig`: only jobs of the page's config; `runningOnly`: no ended jobs. */
export function RedteamJobsStrip({ config, security, traces = false, sameConfig: own = false, runningOnly = false, savings }: { config: string | undefined; security?: boolean; traces?: boolean; sameConfig?: boolean; runningOnly?: boolean; savings?: string }) {
  const jobs = useRedteamJobs(config);
  const [mounted] = useState(() => Date.now());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const path = jobs.data?.config.path;
  const shown = (jobs.data?.jobs ?? []).filter(job => (security === undefined || (job.kind === "run" || job.kind === "proof") === security) && (!traces || job.kind === "traces") && !hidden.has(job.id) && (!own || (path !== undefined && sameConfig(job.config, path)))
    && (job.status === "running" || (!runningOnly && job.endedAt !== undefined && Date.parse(job.endedAt) >= mounted - 60_000)));
  if (!shown.length) return null;
  return <section aria-label="Jobs" className="flex min-w-0 flex-col gap-3">
    {shown.map(job => <JobPanel key={job.id} job={job} savings={savings} onDismiss={() => setHidden(previous => new Set(previous).add(job.id))} />)}
  </section>;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** One job: status, elapsed time, the last lines of output, and Cancel, Open run or a retry without isolation. */
export function JobPanel({ job: initial, onDismiss, savings }: { job: JobView; savings?: string | undefined; onDismiss?: () => void }) {
  const { job, lines, truncated } = useRedteamJobStream(initial);
  const cancel = useCancelRedteamJob();
  const { run, pending } = useStartJob();
  const [confirm, setConfirm] = useState(false);
  const running = !jobDone(job.status);
  const now = useNow(running);
  const box = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [lines]);
  const href = job.suggestPrompts && job.runId && jobDone(job.status)
    ? withConfig("/optimization", job.config, { run: job.runId, savings }) : jobRunHref(job);
  return <Card className="gap-3 p-4">
    <div className="flex flex-wrap items-center gap-2">
      <StatusBadge tone={JOB_TONE[job.status]} dot>{JOB_LABEL[job.status]}</StatusBadge>
      <span className="text-sm font-medium">{job.kind === "evals" ? "Evals" : job.kind === "traces" ? "Production traces" : job.kind === "proof" ? (job.proof?.action === "verify" ? "Re-attack" : "Reproduce") : "Run"}</span>
      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground-1" title={job.config}>{job.config}</span>
      {rerunLabel(job) ? <StatusBadge tone="neutral" appearance="outline">{rerunLabel(job)}</StatusBadge> : null}
      {job.unsafeNoIsolation ? <StatusBadge tone="warning" appearance="outline">no isolation</StatusBadge> : null}
      {job.reason ? <span className="text-xs text-muted-foreground-1">{job.reason}</span> : null}
      <span className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{elapsed(job.startedAt, job.endedAt, now)}</span>
      {running ? <Button variant="outline" size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate(job.id)}>Cancel</Button> : null}
      {href ? <Button variant="secondary" size="sm" render={<Link to={href} />}>{job.suggestPrompts ? "Compare variants" : job.kind === "proof" ? "Open proof" : "Open run"}</Button> : null}
      {job.needsUnsafe ? <Button variant="warning" size="sm" disabled={pending} onClick={() => setConfirm(true)}>Run without isolation</Button> : null}
      {!running && onDismiss ? <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={onDismiss}><X aria-hidden="true" /></Button> : null}
    </div>
    {lines.length ? <pre ref={box} aria-label="Output" aria-live={running ? "polite" : "off"} className="max-h-64 overflow-auto rounded-(--radius-control) border-[0.5px] border-border-1 bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground">{truncated ? "…\n" : ""}{lines.join("\n")}</pre> : null}
    <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Run without isolation?"
      description={`The targets in ${job.config} run on this machine with your access.`}
      confirmLabel="Run" destructive pending={pending} spinner
      onConfirm={() => void run(job.config, job.kind, true, { ...(job.suggestPrompts ? { suggestPrompts: job.suggestPrompts } : {}), ...(job.onlyFailed ? { onlyFailed: job.onlyFailed } : {}), ...(job.resume ? { resume: job.resume } : {}), ...(job.proof ? { proof: job.proof } : {}) }).then(() => { setConfirm(false); onDismiss?.(); })} />
  </Card>;
}
