import { useMutation, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { withConfig } from "./model";
import type { Comparison, RunsResponse, RunView, SetupForm, SetupOptions, SetupPreview, SetupResult } from "./types";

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

export function useRedteamRun(id: string, config: string | undefined) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamRun(client.backendId, config ?? "", id),
    queryFn: async () => readJson<RunView>(await client.request(withConfig(`/api/redteam/runs/${encodeURIComponent(id)}`, config))),
    staleTime: 60_000,
    retry: (count, error) => !(error instanceof ApiError && (error.status === 404 || error.status === 422)) && count < 2,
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

export function useRedteamSetupOptions() {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamSetupOptions(client.backendId),
    queryFn: async () => readJson<SetupOptions>(await client.request("/api/redteam/setup/options")),
    staleTime: Infinity,
  });
}

/** Which tests the form would plan, without writing anything. */
export function useRedteamSetupPreview() {
  const { client } = useBackendApi();
  return useMutation({
    mutationFn: async (form: SetupForm) => readJson<SetupPreview>(await client.request("/api/redteam/setup/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) })),
  });
}

export function useRedteamSetupSave() {
  const { client } = useBackendApi();
  return useMutation({
    mutationFn: async (form: SetupForm) => readJson<SetupResult>(await client.request("/api/redteam/setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) })),
  });
}
