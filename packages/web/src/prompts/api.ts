import { withConfig } from "@/redteam/model";
import { optimizationRun } from "./optimization";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";

/** Mirrors packages/cli/src/web/prompts-routes.ts. Prompt text is user content: render it as text only. */
export interface PromptSummary { name: string; description?: string; current?: string; recorded: boolean; versions: number; labels: Record<string, string>; problems?: string[] }
export interface PromptVersionRow { version: string; at: string; by?: string; description?: string; labels: string[] }
export interface LabelMove { type: "label"; label: string; version: string; previous: string | null; at: string; by?: string; note?: string }
export interface PromptHistory { name: string; current: string | null; recorded: boolean; problems: string[]; labels: Record<string, string>; skippedLines: number; versions: PromptVersionRow[]; events: LabelMove[] }
/** A name with no working file, no recorded version and no label history: the prompt does not exist (the page shows not found). */
export const missingPrompt = (history: Pick<PromptHistory, "current" | "versions" | "events" | "labels" | "problems">): boolean =>
  history.current === null && !history.versions.length && !history.events.length && !Object.keys(history.labels).length && !history.problems.length;
export interface PromptView { name: string; version: string; shortVersion: string; source: "file" | "log"; label?: string; template: string; variables: string[]; model?: string; settings?: Record<string, string | number | boolean>; description?: string }
export interface DiffLine { op: "same" | "add" | "remove"; text: string }
export interface PromptDiff { before: PromptView; after: PromptView; template: DiffLine[]; fields: { field: string; before: string | null; after: string | null }[]; changed: boolean }
export interface VersionScore { version: string; pass: number; fail: number; inconclusive: number; total: number; passRate: number | null; runs: { runId: string; createdAt: string; pass: number; total: number; targets: string[] }[] }

export const short = (version: string): string => version.slice(0, 12);
const base = (name: string, suffix = ""): string => `/api/prompts/${encodeURIComponent(name)}${suffix}`;

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const noRetryOn4xx = (count: number, error: Error) => !(error instanceof ApiError && error.status < 500) && count < 2;

export function usePrompts() {
  const { client } = useBackendApi();
  return useQuery({ queryKey: queryKeys.prompts(client.backendId), queryFn: async () => readJson<{ dir: string; prompts: PromptSummary[] }>(await client.request("/api/prompts")), staleTime: 5_000, retry: noRetryOn4xx });
}

export function usePromptHistory(name: string) {
  const { client } = useBackendApi();
  return useQuery({ queryKey: queryKeys.promptHistory(client.backendId, name), queryFn: async () => readJson<PromptHistory>(await client.request(base(name, "/history"))), staleTime: 5_000, retry: noRetryOn4xx });
}

export function usePromptResults(name: string) {
  const { client } = useBackendApi();
  return useQuery({ queryKey: queryKeys.promptResults(client.backendId, name), queryFn: async () => readJson<{ versions: VersionScore[]; runs: number }>(await client.request(base(name, "/results"))), staleTime: 30_000, retry: noRetryOn4xx });
}

/** `a` and `b` are a version, a label or `current` (the working file). */
export function usePromptDiff(name: string, a: string, b: string, enabled: boolean) {
  const { client } = useBackendApi();
  return useQuery({
    enabled, queryKey: queryKeys.promptDiff(client.backendId, name, `${a}..${b}`),
    queryFn: async () => readJson<PromptDiff>(await client.request(`${base(name, "/diff")}?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`)),
    staleTime: 30_000, retry: noRetryOn4xx,
  });
}

function useRefresh(name: string) {
  const queryClient = useQueryClient(); const { client } = useBackendApi();
  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.prompts(client.backendId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.promptHistory(client.backendId, name) });
  };
}

export function useSetLabel(name: string) {
  const { client } = useBackendApi(); const refresh = useRefresh(name);
  return useMutation({ mutationFn: async ({ label, version }: { label: string; version: string }) => readJson<{ version: string; previous: string | null; changed: boolean }>(await client.request(base(name, "/labels"), post({ label, version }))), onSuccess: refresh });
}

export function useRollback(name: string) {
  const { client } = useBackendApi(); const refresh = useRefresh(name);
  return useMutation({ mutationFn: async (label: string) => readJson<{ version: string; previous: string }>(await client.request(base(name, "/rollback"), post({ label }))), onSuccess: refresh });
}

export function useCommitPrompt(name: string) {
  const { client } = useBackendApi(); const refresh = useRefresh(name);
  return useMutation({ mutationFn: async () => readJson<{ version: string; created: boolean }>(await client.request(base(name, "/commit"), post({}))), onSuccess: refresh });
}

export function useOptimizationRun(id: string, config?: string) {
  const { client } = useBackendApi();
  const path = "/api/redteam/runs/" + encodeURIComponent(id) + "/export";
  return useQuery({
    queryKey: queryKeys.redteamRun(client.backendId, config ?? "", id, "optimization"),
    queryFn: async () => optimizationRun(await readJson(await client.request(withConfig(path, config, { format: "json" })))),
    staleTime: 60_000, retry: noRetryOn4xx,
  });
}

export function useRecordCandidate(name: string, config?: string) {
  const { client } = useBackendApi();
  const refresh = useRefresh(name);
  return useMutation({
    mutationFn: async (input: { runId: string; promptId: string; template: string; sourceVersion: string }) =>
      readJson<{ version: string; created: boolean }>(await client.request(withConfig(base(name, "/candidate"), config), post(input))),
    onSuccess: refresh,
  });
}
