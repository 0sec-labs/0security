import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import type { StatusTone } from "@/ui/components/status-badge";

/**
 * Mirrors packages/cli/src/web/model-scan-store.ts and model-scan-routes.ts. File results describe untrusted model files:
 * render every string as text only.
 */
export type ModelVerdict = "dangerous" | "unrecognised" | "none-found" | "not-pickle" | "not-scanned";
export interface ModelFinding { risk: "dangerous" | "unrecognised"; module: string; name: string; qualified: string; reason: string; opcodes: string[]; called: boolean; member?: string; kind?: string; cves?: string[] }
export interface ModelHint { member?: string; tensor: string; message: string }
export interface ModelFile { path: string; size: number; format: string; verdict: ModelVerdict; summary: string; findings: ModelFinding[]; expectedImports: number; warnings: string[]; hints?: ModelHint[]; complete: boolean; protocol?: number }
export interface ModelScanCounts { files: number; dangerous: number; unrecognised: number; noneFound: number; notPickle: number; notScanned: number; incomplete: number; findings: number; hints: number }
export interface ModelScanSettings { weightStats: boolean; metadata: boolean; blocklist: string[] }
export interface ModelScanSummary {
  id: string; createdAt: string; root: string; path: string; folder: boolean; settings: ModelScanSettings; exitCode: number; counts: ModelScanCounts;
  skippedSymlinks: number; truncated: boolean; durationMs: number; finding?: { scanId: string; findings: number; at: string };
}
export interface ModelScanRecord extends ModelScanSummary { files: ModelFile[] }
export interface ModelScanList { root: string; scans: ModelScanSummary[]; skipped: { id: string; reason: string }[]; running?: { id: string; path: string; startedAt: string } }
export interface ModelScanStart { path: string; weightStats?: boolean; metadata?: boolean; blocklist?: string[] }

export const VERDICT_LABEL: Record<ModelVerdict, string> = {
  dangerous: "Dangerous", unrecognised: "Unrecognised imports", "none-found": "No dangerous imports found", "not-pickle": "Not a pickle format", "not-scanned": "Not scanned",
};
export const VERDICT_TONE: Record<ModelVerdict, StatusTone> = { dangerous: "danger", unrecognised: "warning", "none-found": "success", "not-pickle": "neutral", "not-scanned": "warning" };
const VERDICT_ORDER: ModelVerdict[] = ["dangerous", "unrecognised", "not-scanned", "none-found", "not-pickle"];

/** Files with something to look at first: dangerous, then unrecognised, then not scanned; by path within each. */
export function sortFiles(files: readonly ModelFile[]): ModelFile[] {
  return [...files].sort((a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) || a.path.localeCompare(b.path));
}

/** The one-word outcome of a scan for the history list. */
export function scanOutcome(counts: ModelScanCounts): { label: string; tone: StatusTone } {
  if (counts.dangerous) return { label: `${counts.dangerous} dangerous`, tone: "danger" };
  if (counts.unrecognised || counts.notScanned) return { label: "Review", tone: "warning" };
  if (!counts.files) return { label: "No model files", tone: "neutral" };
  return { label: "Nothing dangerous found", tone: "success" };
}

/** Label for one finding: what kind of problem it is. */
export const findingLabel = (item: ModelFinding): string => item.risk === "dangerous" ? "Dangerous" : item.kind ? "Review" : "Unrecognised import";

/** The start body from the form: the path trimmed, blocklist patterns split on commas and new lines. */
export function startBody(path: string, weightStats: boolean, metadata: boolean, blocklist: string): ModelScanStart {
  const patterns = blocklist.split(/[,\n]/).map(item => item.trim()).filter(Boolean);
  return { path: path.trim(), ...(weightStats ? { weightStats: true } : {}), ...(metadata ? {} : { metadata: false }), ...(patterns.length ? { blocklist: patterns } : {}) };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}
const jsonBody = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const BASE = "/api/redteam/model-scans";

export function useModelScans() {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.modelScans(client.backendId),
    queryFn: async () => readJson<ModelScanList>(await client.request(BASE)),
    staleTime: 5_000,
  });
}

export function useModelScan(id: string) {
  const { client } = useBackendApi();
  return useQuery({
    enabled: Boolean(id),
    queryKey: queryKeys.modelScan(client.backendId, id),
    queryFn: async () => readJson<ModelScanRecord>(await client.request(`${BASE}/${encodeURIComponent(id)}`)),
    staleTime: 60_000,
    retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
  });
}

export function useStartModelScan() {
  const { client } = useBackendApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: ModelScanStart) => readJson<ModelScanRecord>(await client.request(BASE, jsonBody("POST", body))),
    onSuccess: record => {
      queryClient.setQueryData(queryKeys.modelScan(client.backendId, record.id), record);
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelScans(client.backendId) });
    },
    onError: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.modelScans(client.backendId) }); },
  });
}

export function useDeleteModelScan() {
  const { client } = useBackendApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => readJson<{ deleted: string }>(await client.request(`${BASE}/${encodeURIComponent(id)}`, { method: "DELETE" })),
    onSuccess: ({ deleted }) => {
      queryClient.removeQueries({ queryKey: queryKeys.modelScan(client.backendId, deleted) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelScans(client.backendId) });
    },
  });
}

export function useSendModelScanToFindings(id: string) {
  const { client } = useBackendApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => readJson<{ scanId: string; findings: number; alreadyImported: boolean }>(await client.request(`${BASE}/${encodeURIComponent(id)}/findings`, jsonBody("POST", {}))),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelScan(client.backendId, id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelScans(client.backendId) });
    },
  });
}
