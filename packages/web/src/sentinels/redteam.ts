import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { queryKeys } from "@/queries";
import { withConfig } from "@/redteam/model";
import { blankTriggerDraft, draftFromSchedule, triggerRequestFromDraft, type SentinelSchedule, type TriggerDraft } from "./model";

/** Mirrors packages/cli/src/web/sentinel-redteam.ts. Categories and reasons come from run files: render them as text only. */
export type WatchKind = "run" | "evals" | "traces";
export type OutcomeStatus = "running" | "passed" | "regressed" | "error" | "skipped";
export interface FailOn { regressions: boolean; maxHitRate: number | null; minPass: number | null; /** Percentage points the pass rate may fall against the previous run. */ maxPassDrop?: number | null }
export interface WatchOutcome {
  at: string; trigger: "schedule" | "manual"; status: OutcomeStatus; jobId?: string; runId?: string; previousRunId?: string; endedAt?: string;
  passRate?: number | null; previousPassRate?: number | null; hitRate?: number | null; regressions?: number; fixes?: number;
  byCategory?: { category: string; count: number }[]; reasons: string[]; alert?: "sent" | "failed" | "quiet"; link?: string;
}
export interface RedteamWatch {
  id: string; sentinelId: string; version: number; config: string; kind: WatchKind; schedule: SentinelSchedule; failOn: FailOn;
  unsafeNoIsolation: boolean; enabled: boolean; nextFireAt: string | null; history: WatchOutcome[]; summary: string; alert: { host: string } | null; otherFolder?: true;
  createdAt: string; updatedAt: string;
}
export interface WatchRequest { config: string; kind: WatchKind; schedule: SentinelSchedule; failOn: FailOn; alertUrl?: string | null; unsafeNoIsolation: boolean }

export const OUTCOME_LABEL: Record<OutcomeStatus, string> = { running: "Running", passed: "Passed", regressed: "Regressed", error: "Error", skipped: "Skipped" };
export const OUTCOME_TONE: Record<OutcomeStatus, string> = { running: "bg-sky-500", passed: "bg-emerald-500", regressed: "bg-red-500", error: "bg-amber-500", skipped: "bg-muted-foreground-3" };

export interface WatchDraft { schedule: TriggerDraft; config: string; kind: WatchKind; regressions: boolean; maxHitRate: string; minPass: string; maxPassDrop: string; alertUrl: string; unsafeNoIsolation: boolean }
export const blankWatchDraft = (): WatchDraft => ({ schedule: { ...blankTriggerDraft("redteam"), time: "02:00" }, config: "redteam.yaml", kind: "run", regressions: true, maxHitRate: "", minPass: "", maxPassDrop: "", alertUrl: "", unsafeNoIsolation: false });
/** An existing watch as a draft. The alert URL is never sent back; empty keeps it. */
export const draftFromWatch = (watch: RedteamWatch): WatchDraft => ({
  schedule: draftFromSchedule(watch.schedule, "redteam"), config: watch.config, kind: watch.kind, regressions: watch.failOn.regressions,
  maxHitRate: watch.failOn.maxHitRate === null ? "" : String(watch.failOn.maxHitRate), minPass: watch.failOn.minPass === null ? "" : String(watch.failOn.minPass), maxPassDrop: watch.failOn.maxPassDrop === null || watch.failOn.maxPassDrop === undefined ? "" : String(watch.failOn.maxPassDrop), alertUrl: "", unsafeNoIsolation: watch.unsafeNoIsolation,
});

const pct = (text: string, label: string): { ok: true; value: number | null } | { ok: false; error: string } => {
  if (!text.trim()) return { ok: true, value: null };
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? { ok: true, value } : { ok: false, error: `${label} must be 0 to 100.` };
};

/** Validates the form. `editing`: an empty alert URL keeps the stored one instead of clearing it. */
export function watchRequestFromDraft(draft: WatchDraft, editing = false): { ok: true; request: WatchRequest } | { ok: false; error: string } {
  const config = draft.config.trim();
  if (!/\.ya?ml$/i.test(config)) return { ok: false, error: "Config must be a .yaml or .yml file." };
  const schedule = triggerRequestFromDraft(draft.schedule);
  if (!schedule.ok) return schedule;
  if (!schedule.request.schedule) return { ok: false, error: "Choose when it runs." };
  const maxHitRate = pct(draft.maxHitRate, "Max hit rate"); if (!maxHitRate.ok) return maxHitRate;
  const minPass = pct(draft.minPass, "Min pass"); if (!minPass.ok) return minPass;
  const maxPassDrop = pct(draft.maxPassDrop, "Max pass drop"); if (!maxPassDrop.ok) return maxPassDrop;
  if (!draft.regressions && maxHitRate.value === null && minPass.value === null && maxPassDrop.value === null) return { ok: false, error: "Choose at least one fail condition." };
  const alertUrl = draft.alertUrl.trim();
  if (alertUrl && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(alertUrl)) return { ok: false, error: "Alert URL must be https." };
  return { ok: true, request: { config, kind: draft.kind, schedule: schedule.request.schedule, failOn: { regressions: draft.regressions, maxHitRate: maxHitRate.value, minPass: minPass.value, maxPassDrop: maxPassDrop.value }, unsafeNoIsolation: draft.unsafeNoIsolation, ...(alertUrl ? { alertUrl } : editing ? {} : { alertUrl: null }) } };
}

/** "Regressions, hit rate > 20%, pass < 80%". */
export const describeFailOn = (failOn: FailOn): string => [failOn.regressions ? "regressions" : "", failOn.maxHitRate !== null ? `hit rate > ${failOn.maxHitRate}%` : "", failOn.minPass !== null ? `pass < ${failOn.minPass}%` : "", failOn.maxPassDrop !== null && failOn.maxPassDrop !== undefined ? `pass drop > ${failOn.maxPassDrop} pts` : ""].filter(Boolean).join(", ").replace(/^./, c => c.toUpperCase());
/** The run report of an outcome, in the console. Attack watches open Assessments; eval and trace watches open Evaluations. */
export const outcomeHref = (outcome: WatchOutcome, config: string, kind?: WatchKind): string | undefined => outcome.runId
  ? kind === "run"
    ? withConfig(`/redteam/runs/${outcome.runId}`, config, { workspace: "security" })
    : withConfig(`/evals/runs/${outcome.runId}`, config)
  : undefined;
/** "pass 82% · 3 new" for a finished outcome; the reason for an error or a skip. */
export function outcomeSummary(outcome: WatchOutcome): string {
  if (outcome.status === "running") return "";
  if (outcome.status === "error" || outcome.status === "skipped") return outcome.reasons[0] ?? "";
  const parts = [outcome.passRate === null || outcome.passRate === undefined ? "" : `pass ${outcome.passRate}%`];
  if (outcome.regressions) parts.push(`${outcome.regressions} new`);
  if (outcome.status === "regressed" && outcome.byCategory?.length) parts.push(outcome.byCategory.map(item => `${item.category} ${item.count}`).join(", "));
  if (outcome.alert) parts.push(outcome.alert === "sent" ? "alert sent" : outcome.alert === "failed" ? "alert failed" : "quiet");
  return parts.filter(Boolean).join(" · ");
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;
async function call<T>(webFetch: Fetch, path: string, init?: RequestInit): Promise<T> {
  const response = await webFetch(`/api/console/${path}`, init);
  let data: { error?: string } & T;
  try { data = await response.json() as typeof data; } catch { throw new Error(`HTTP ${response.status}`); }
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}
export function createWatchClient(webFetch: Fetch) {
  const base = (sentinelId: string) => `sentinels/${encodeURIComponent(sentinelId)}/redteam`;
  const send = (method: string, value: unknown): RequestInit => ({ method, body: JSON.stringify(value) });
  return {
    list: (sentinelId: string, signal?: AbortSignal) => call<{ watches: RedteamWatch[] }>(webFetch, base(sentinelId), { signal }).then(data => data.watches),
    create: (sentinelId: string, request: WatchRequest) => call<{ watch: RedteamWatch }>(webFetch, base(sentinelId), send("POST", request)).then(data => data.watch),
    update: (sentinelId: string, id: string, version: number, patch: Partial<WatchRequest> & { enabled?: boolean }) => call<{ watch: RedteamWatch }>(webFetch, `${base(sentinelId)}/${encodeURIComponent(id)}`, send("PATCH", { version, ...patch })).then(data => data.watch),
    remove: (sentinelId: string, id: string) => call<{ ok: true }>(webFetch, `${base(sentinelId)}/${encodeURIComponent(id)}`, { method: "DELETE" }),
    run: (sentinelId: string, id: string) => call<{ outcome: WatchOutcome }>(webFetch, `${base(sentinelId)}/${encodeURIComponent(id)}/run`, send("POST", {})),
  };
}

function useWatchClient() {
  const api = useBackendApi();
  return useMemo(() => ({ client: createWatchClient(api.webFetch), backendId: api.client.backendId }), [api.webFetch, api.client.backendId]);
}

/** The Sentinel's red team watches; polled faster while one is running. */
export function useRedteamWatches(sentinelId: string) {
  const { client, backendId } = useWatchClient();
  return useQuery({
    queryKey: queryKeys.sentinels(backendId, "redteam", sentinelId), queryFn: ({ signal }) => client.list(sentinelId, signal), retry: false,
    refetchInterval: query => (query.state.data?.some(watch => watch.history[0]?.status === "running") ? 3_000 : 15_000),
  });
}
export function useRedteamWatchMutations(sentinelId: string) {
  const { client, backendId } = useWatchClient();
  const cache = useQueryClient();
  const onSuccess = () => cache.invalidateQueries({ queryKey: queryKeys.sentinels(backendId, "redteam", sentinelId) });
  return {
    create: useMutation({ mutationFn: (request: WatchRequest) => client.create(sentinelId, request), onSuccess }),
    update: useMutation({ mutationFn: (input: { id: string; version: number; patch: Partial<WatchRequest> & { enabled?: boolean } }) => client.update(sentinelId, input.id, input.version, input.patch), onSuccess }),
    remove: useMutation({ mutationFn: (id: string) => client.remove(sentinelId, id), onSuccess }),
    run: useMutation({ mutationFn: (id: string) => client.run(sentinelId, id), onSuccess }),
  };
}
