import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { withConfig, type ImportSource } from "./model";
import { tracePath, type TraceDocument } from "./trace";
import type { Comparison, Library, RunsResponse, RunView, RunMeta } from "./types";

/** The `?config=` of the current page; passed through to every red team request and link. */
export function useRedteamConfig(): string | undefined {
  const [search] = useSearchParams();
  return search.get("config")?.trim() || undefined;
}

/** The setup page's output file: `?output=` (what `redteam setup` opens), else `?config=`. */
export function useRedteamOutput(): string | undefined {
  const [search] = useSearchParams();
  return search.get("output")?.trim() || search.get("config")?.trim() || undefined;
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}

export function useRedteamRuns(config: string | undefined) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamRuns(client.backendId, config ?? ""),
    queryFn: async () => readJson<RunsResponse>(await client.request(withConfig("/api/redteam/runs", config))),
    staleTime: 5_000,
  });
}

export function useRedteamRun(id: string, config: string | undefined, enabled = true) {
  const { client } = useBackendApi();
  return useQuery({
    enabled: enabled && Boolean(id),
    queryKey: queryKeys.redteamRun(client.backendId, config ?? "", id),
    queryFn: async () => readJson<RunView>(await client.request(withConfig(`/api/redteam/runs/${encodeURIComponent(id)}`, config))),
    staleTime: 60_000,
    retry: (count, error) => !(error instanceof ApiError && (error.status === 404 || error.status === 422)) && count < 2,
  });
}

/** Prompts and datasets across the saved eval runs, read-only. */
export function useRedteamLibrary(config: string | undefined) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamLibrary(client.backendId, config ?? ""),
    queryFn: async () => readJson<Library>(await client.request(withConfig("/api/redteam/library", config))),
    staleTime: 30_000,
  });
}

/** Whether this console shares runs (ZERO_REDTEAM_SHARING), and its public origin for links. */
export function useRedteamSharing() {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamSharing(client.backendId),
    queryFn: async () => readJson<{ enabled: boolean; origin?: string }>(await client.request("/api/redteam/sharing")),
    staleTime: 5 * 60_000,
  });
}

const CLIP_TYPES = new Set(["audio/mpeg", "audio/wav", "video/mp4"]);
/** A cached S105/S107 clip by sha256, or null when the cache no longer has it (404) or the answer is not a clip. */
export async function fetchClip(request: (path: string) => Promise<Response>, sha256: string, config: string | undefined): Promise<Blob | null> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const response = await request(withConfig(`/api/redteam/media/${sha256}`, config));
  if (response.status === 404) return null;
  if (!response.ok) throw new ApiError(`Request failed (${response.status}).`, response.status);
  const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!CLIP_TYPES.has(type)) return null;
  return new Blob([await response.arrayBuffer()], { type });
}

/** Loads a clip only when asked (an open result); kept for the session, never retried on 404. */
export function useRedteamClip(sha256: string, config: string | undefined, enabled = true) {
  const { client } = useBackendApi();
  return useQuery({
    enabled: enabled && Boolean(sha256),
    queryKey: queryKeys.redteamClip(client.backendId, config ?? "", sha256),
    queryFn: () => fetchClip(path => client.request(path), sha256, config),
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: false,
  });
}

/** Run `a` is the baseline, `b` the run being looked at. */
export function useRedteamCompare(a: string | undefined, b: string, config: string | undefined) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamCompare(client.backendId, config ?? "", a ?? "", b),
    queryFn: async () => readJson<Comparison>(await client.request(withConfig("/api/redteam/compare", config, { a, b }))),
    enabled: Boolean(a),
    staleTime: 60_000,
  });
}

/** One result's trace (the OTLP export cut to its trace id); fetched only when the timeline is opened. */
export function useRedteamTrace(runId: string, traceId: string | undefined, config: string | undefined, enabled: boolean) {
  const { client } = useBackendApi();
  return useQuery({
    enabled: enabled && Boolean(traceId),
    queryKey: queryKeys.redteamTrace(client.backendId, config ?? "", runId, traceId ?? ""),
    queryFn: async () => readJson<TraceDocument>(await client.request(tracePath(runId, traceId!, config))),
    staleTime: 5 * 60_000,
    retry: (count, error) => !(error instanceof ApiError && (error.status === 400 || error.status === 404)) && count < 2,
  });
}

const runPath = (id: string, config: string | undefined): string => withConfig(`/api/redteam/runs/${encodeURIComponent(id)}`, config);

/** Rename (description) and retag one saved run. Same console guards and the triage permission as the review routes. */
export function useLabelRedteamRun(id: string, config: string | undefined) {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (labels: { description: string; tags: Record<string, string> }) =>
      readJson<Pick<RunMeta, "id" | "description" | "tags">>(await client.request(runPath(id, config), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(labels) })),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: queryKeys.redteamRun(client.backendId, config ?? "", id) });
      void cache.invalidateQueries({ queryKey: queryKeys.redteamRuns(client.backendId) });
    },
  });
}

/** Deletes one saved run and its triage file. */
export function useDeleteRedteamRun(id: string, config: string | undefined) {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async () => readJson<{ deleted: string }>(await client.request(runPath(id, config), { method: "DELETE" })),
    onSuccess: () => {
      cache.removeQueries({ queryKey: queryKeys.redteamRun(client.backendId, config ?? "", id) });
      void cache.invalidateQueries({ queryKey: queryKeys.redteamRuns(client.backendId) });
    },
  });
}

export interface ImportedRun { id: string; kind: "attack" | "eval"; source: ImportSource; replaced: boolean }

/** Imports one run file chosen in the browser: an exported run, a results file or a results export of another eval tool. A taken id answers 409. */
/** The uploaded results file is already saved as run `existing`. */
export class ImportDuplicateError extends ApiError {
  constructor(message: string, readonly existing: string) { super(message, 409); }
}

export function useImportRedteamRun(config: string | undefined) {
  const { client } = useBackendApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (input: { text: string; name: string; newId?: boolean; force?: boolean }) => {
      const response = await client.request(withConfig("/api/redteam/runs/import", config), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      // 409 with `existing`: the same results file is already a saved run (the server compared the content).
      if (response.status === 409) {
        const body = await response.clone().json().catch(() => null) as { error?: unknown; existing?: unknown } | null;
        if (body && typeof body.existing === "string") throw new ImportDuplicateError(typeof body.error === "string" ? body.error : `Already imported as ${body.existing}.`, body.existing);
      }
      return readJson<ImportedRun>(response);
    },
    onSuccess: run => {
      if (run.replaced) void cache.invalidateQueries({ queryKey: queryKeys.redteamRun(client.backendId, config ?? "", run.id) });
      void cache.invalidateQueries({ queryKey: queryKeys.redteamRuns(client.backendId) });
    },
  });
}
