import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { withConfig } from "./model";
import type { DatasetCase, DatasetDiff, DatasetDocument, DatasetHistory, DatasetList, FromResultAnswer, SaveAnswer } from "./datasets";

/** Mirrors packages/cli/src/web/redteam-dataset-routes.ts. */
export const datasetsPath = (config: string | undefined, suffix = "", extra: Record<string, string> = {}): string => withConfig(`/api/redteam/datasets${suffix}`, config, extra);
export const datasetPath = (name: string, config: string | undefined, suffix = "", extra: Record<string, string> = {}): string => datasetsPath(config, `/${encodeURIComponent(name)}${suffix}`, extra);

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}
const send = (method: string, body?: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const noRetryOn4xx = (count: number, error: Error) => !(error instanceof ApiError && error.status < 500) && count < 2;

function useScope(config: string | undefined) {
  const { client } = useBackendApi();
  return { client, scope: [client.backendId, config ?? ""] as const };
}

export function useDatasetFiles(config: string | undefined, enabled = true) {
  const { client, scope } = useScope(config);
  return useQuery({ enabled, queryKey: queryKeys.redteamDatasets(...scope), queryFn: async () => readJson<DatasetList>(await client.request(datasetsPath(config))), staleTime: 5_000, retry: noRetryOn4xx });
}

export function useDatasetFile(name: string, config: string | undefined) {
  const { client, scope } = useScope(config);
  return useQuery({ queryKey: queryKeys.redteamDataset(...scope, name), queryFn: async () => readJson<DatasetDocument>(await client.request(datasetPath(name, config))), staleTime: 5_000, retry: noRetryOn4xx });
}

export function useDatasetHistory(name: string, config: string | undefined) {
  const { client, scope } = useScope(config);
  return useQuery({ queryKey: queryKeys.redteamDatasetHistory(...scope, name), queryFn: async () => readJson<DatasetHistory>(await client.request(datasetPath(name, config, "/history"))), staleTime: 5_000, retry: noRetryOn4xx });
}

/** `a` and `b` are a version hash (or prefix) or `current`. */
export function useDatasetDiff(name: string, a: string, b: string, config: string | undefined, enabled: boolean) {
  const { client, scope } = useScope(config);
  return useQuery({
    enabled, queryKey: queryKeys.redteamDatasetDiff(...scope, name, `${a}..${b}`),
    queryFn: async () => readJson<DatasetDiff>(await client.request(datasetPath(name, config, "/diff", { a, b }))),
    staleTime: 30_000, retry: noRetryOn4xx,
  });
}

/** Refreshes the list, and the dataset and its history when a name is given. */
function useRefresh(config: string | undefined) {
  const queryClient = useQueryClient();
  const { scope } = useScope(config);
  return (name?: string) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.redteamDatasets(...scope) });
    if (name) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.redteamDataset(...scope, name) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.redteamDatasetHistory(...scope, name) });
    }
  };
}

export function useCreateDataset(config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async ({ name, cases = [] }: { name: string; cases?: DatasetCase[] }) => readJson<SaveAnswer & { path: string }>(await client.request(datasetsPath(config), send("POST", { name, cases }))),
    onSuccess: answer => refresh(answer.name),
  });
}

export function useImportDataset(config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async (body: { name: string; format: string; text: string; mode: "create" | "append" | "replace" }) => readJson<SaveAnswer & { imported: number }>(await client.request(datasetsPath(config, "/import"), send("POST", body))),
    onSuccess: answer => refresh(answer.name),
  });
}

/** Saves the whole case list; `baseHash` makes a concurrent edit a 409 instead of a silent overwrite. */
export function useSaveDataset(name: string, config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async ({ cases, baseHash, note }: { cases: DatasetCase[]; baseHash: string; note?: string }) => readJson<SaveAnswer>(await client.request(datasetPath(name, config), send("PUT", { cases, baseHash, ...(note ? { note } : {}) }))),
    onSuccess: () => refresh(name),
  });
}

export function useDuplicateDataset(name: string, config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async (to: string) => readJson<{ name: string; hash: string }>(await client.request(datasetPath(name, config, "/duplicate"), send("POST", { name: to }))),
    onSuccess: answer => refresh(answer.name),
  });
}

export function useDeleteDataset(name: string, config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async () => readJson<{ name: string; deleted: boolean }>(await client.request(datasetPath(name, config), send("DELETE"))),
    onSuccess: () => refresh(name),
  });
}

/** Adds one result of a saved run to a dataset as a regression case, creating the dataset when `create` is set. */
export function useAddResultToDataset(config: string | undefined) {
  const { client } = useScope(config); const refresh = useRefresh(config);
  return useMutation({
    mutationFn: async ({ name, runId, key, create, expected }: { name: string; runId: string; key: string; create: boolean; expected?: string }) => readJson<FromResultAnswer>(await client.request(datasetPath(name, config, "/from-result"), send("POST", { runId, key, create, expected }))),
    onSuccess: answer => refresh(answer.name),
  });
}

/** Downloads the dataset in a format; the browser saves it under the name the server sends. */
export function useDatasetDownload(name: string, config: string | undefined) {
  const { client } = useScope(config);
  return async (format: string) => {
    const response = await client.request(datasetPath(name, config, "/export", { format }));
    if (!response.ok) await readJson(response);
    const blob = await response.blob();
    const filename = response.headers.get("content-disposition")?.match(/filename="([^"\r\n]+)"/)?.[1] || `${name}.${format}`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
}
