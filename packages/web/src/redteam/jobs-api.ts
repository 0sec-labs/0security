import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { withConfig } from "./model";

/** Mirrors packages/cli/src/web/redteam-jobs.ts. Output lines came from a child process: render them as text only. */
export type JobKind = "run" | "evals" | "proof" | "traces";
/** Kind proof: `redteam proof reproduce|verify` on one finding; `run` and `result` start a new proof. */
export interface ProofJob { action: "reproduce" | "verify"; id?: string; run?: string; result?: string; control?: boolean }
export type JobStatus = "running" | "passed" | "failed" | "inconclusive" | "error" | "cancelled";
export interface JobView {
  id: string; kind: JobKind; status: JobStatus; config: string; startedAt: string; endedAt?: string; exitCode?: number; runId?: string;
  unsafeNoIsolation: boolean; needsUnsafe?: boolean;
  /** `--only-failed`: "previous" or a run id. */
  suggestPrompts?: number;
  onlyFailed?: string;
  /** `--resume`: a run id. */
  resume?: string;
  /** Why it ended without an exit code ("console restarted"). */
  reason?: string;
  /** Kind proof: the proof (its id is always set in a job the server answers with). */
  proof?: ProofJob & { id: string };
}
export interface JobDetail extends JobView { log: string; truncated: boolean }
/** `pull`: the config names a trace store (tracing.pull), so a traces job can re-score production traces. Absent from older servers. */
export interface JobsResponse { jobs: JobView[]; config: { path: string; exists: boolean; kind: "run" | "evals"; pull?: boolean } }
/** onlyFailed and resume are for kind run, one of them at most. */
export interface Rerun { suggestFromRun?: string; suggestPrompts?: number; onlyFailed?: string; resume?: string; /** A proof job to start again (without isolation, after the CLI asked for it). */ proof?: ProofJob }
export interface StartJob extends Rerun { config?: string; kind: JobKind; unsafeNoIsolation?: boolean; proof?: ProofJob }

export const JOB_LABEL: Record<JobStatus, string> = { running: "Running", passed: "Passed", failed: "Failed", inconclusive: "Inconclusive", error: "Error", cancelled: "Cancelled" };
export const JOB_TONE: Record<JobStatus, "info" | "success" | "danger" | "warning" | "neutral"> = { running: "info", passed: "success", failed: "danger", inconclusive: "neutral", error: "warning", cancelled: "neutral" };
export const jobDone = (status: JobStatus): boolean => status !== "running";
/** A finished job whose run file can be opened. */
export const jobRunHref = (job: Pick<JobView, "runId" | "config" | "status" | "proof" | "kind">): string | undefined => job.proof?.id
  ? withConfig(`/redteam/proofs/${job.proof.id}`, job.config)
  : job.runId && jobDone(job.status)
    ? job.kind === "run"
      ? withConfig(`/redteam/runs/${job.runId}`, job.config, { workspace: "security" })
      : withConfig(`/evals/runs/${job.runId}`, job.config)
    : undefined;

/** The job kind Re-run starts for a saved run: production trace runs re-score traces, eval runs re-run evals, attack runs re-run the attack. */
export function rerunKind(run: { kind: "attack" | "eval"; tags?: Record<string, string> }): JobKind {
  if (run.kind === "attack") return "run";
  return run.tags?.["source"] === "production-traces" ? "traces" : "evals";
}

/** Why Re-run is unavailable for a job kind, or undefined when it can start. Traces need a config with tracing.pull. */
export function rerunBlocked(kind: JobKind | undefined, config: JobsResponse["config"] | undefined): string | undefined {
  if (!kind || !config) return "Loading the config";
  if (!config.exists) return "The config of this run is not in the project folder.";
  if (kind === "traces" && !config.pull) return "Re-scoring needs a tracing.pull block in the config to fetch production traces. Score a new export with redteam traces score --file.";
  return undefined;
}

/** What a job re-ran, as a short label: `only failed of <run>` or `resume <run>`; undefined for a plain job. */
export function rerunLabel(job: Rerun): string | undefined {
  if (job.resume) return `resume ${job.resume}`;
  if (job.onlyFailed) return `only failed of ${job.onlyFailed === "previous" ? "previous" : job.onlyFailed}`;
  return undefined;
}

/** Elapsed time as `12s`, `3m 05s` or `1h 02m`. */
export function elapsed(startedAt: string, endedAt: string | undefined, now: number): string {
  const ms = Math.max(0, (endedAt ? Date.parse(endedAt) : now) - Date.parse(startedAt));
  if (!Number.isFinite(ms)) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export interface SseFrame { event: string; data: string }
/** Splits a Server-Sent Events buffer into whole frames and the unfinished rest. Comment lines (heartbeats) are dropped. */
export function parseSse(buffer: string): { frames: SseFrame[]; rest: string } {
  const parts = buffer.replace(/\r\n?/g, "\n").split("\n\n");
  const rest = parts.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const part of parts) {
    let event = "message"; const data: string[] = [];
    for (const line of part.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) frames.push({ event, data: data.join("\n") });
  }
  return { frames, rest };
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}

export function useRedteamJobs(config: string | undefined) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamJobs(client.backendId, config ?? ""),
    queryFn: async () => readJson<JobsResponse>(await client.request(withConfig("/api/redteam/jobs", config))),
    staleTime: 2_000,
    refetchInterval: query => query.state.data?.jobs.some(job => job.status === "running") ? 5_000 : false,
  });
}

export function useStartRedteamJob() {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (input: StartJob) => readJson<JobView>(await client.request("/api/redteam/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })),
    onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.redteamJobs(client.backendId) }),
  });
}

export function useCancelRedteamJob() {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => readJson<JobView>(await client.request(`/api/redteam/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" })),
    onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.redteamJobs(client.backendId) }),
  });
}

const SHOWN_LINES = 400;

/** One job, live: its output and status from the events stream, reconnecting while it runs. Refreshes the run list when it ends. */
export function useRedteamJobStream(initial: JobView): { job: JobView; lines: string[]; truncated: boolean } {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  const [state, setState] = useState<{ job: JobView; lines: string[]; truncated: boolean }>({ job: initial, lines: [], truncated: false });
  const id = initial.id;
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    let ended = false;
    const end = (job: JobView) => {
      ended = true;
      setState(previous => ({ ...previous, job }));
      void cache.invalidateQueries({ queryKey: queryKeys.redteamRuns(client.backendId) });
      void cache.invalidateQueries({ queryKey: queryKeys.redteamProofs(client.backendId) });
      void cache.invalidateQueries({ queryKey: queryKeys.redteamJobs(client.backendId) });
    };
    void (async () => {
      let backoff = 1000;
      while (!signal.aborted && !ended) {
        try {
          const response = await client.request(`/api/redteam/jobs/${encodeURIComponent(id)}/events`, { signal, headers: { Accept: "text/event-stream" } });
          if (response.status === 404) return;
          if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error(`Job stream unavailable (${response.status}).`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            while (!signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              const parsed = parseSse(buffer + decoder.decode(value, { stream: true }));
              buffer = parsed.rest;
              for (const frame of parsed.frames) {
                const data = JSON.parse(frame.data) as unknown;
                if (frame.event === "snapshot") {
                  const { log, truncated, ...job } = data as JobDetail;
                  setState({ job, lines: log ? log.split("\n").slice(-SHOWN_LINES) : [], truncated: truncated || (log ? log.split("\n").length > SHOWN_LINES : false) });
                } else if (frame.event === "output") {
                  const lines = (data as { lines: string[] }).lines;
                  setState(previous => { const next = [...previous.lines, ...lines]; return { ...previous, lines: next.slice(-SHOWN_LINES), truncated: previous.truncated || next.length > SHOWN_LINES }; });
                } else if (frame.event === "end") end(data as JobView);
              }
              backoff = 1000;
            }
          } finally { await reader.cancel().catch(() => {}); }
        } catch { /* retried below */ }
        if (signal.aborted || ended) return;
        await new Promise(resolve => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, 10_000);
      }
    })();
    return () => abort.abort();
  }, [cache, client, id]);
  return state;
}
