import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { useRedteamConfig } from "./api";
import { useStartRedteamJob, type ProofJob } from "./jobs-api";
import { withConfig } from "./model";
import type { FixSource, ProofList, ProofView } from "./proof-model";

/** Mirrors packages/cli/src/web/redteam-proof-routes.ts. */
async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}
const noRetryOn4xx = (count: number, error: unknown) => !(error instanceof ApiError && error.status < 500) && count < 2;

/** Proofs of one run, or of one code finding (`finding`: its fingerprint). */
export function useProofs(filter: { run?: string; finding?: string }, options: { config?: string | undefined; enabled?: boolean } = {}) {
  const { client } = useBackendApi();
  const current = useRedteamConfig();
  const config = options.config ?? current;
  return useQuery({
    queryKey: queryKeys.redteamProofs(client.backendId, config ?? "", filter.run ?? "", filter.finding ?? ""),
    queryFn: async () => readJson<ProofList>(await client.request(withConfig("/api/redteam/proofs", config, { run: filter.run, finding: filter.finding }))),
    staleTime: 10_000, retry: noRetryOn4xx, enabled: options.enabled ?? true,
  });
}

export function useProof(id: string) {
  const { client } = useBackendApi();
  const config = useRedteamConfig();
  return useQuery({
    queryKey: queryKeys.redteamProofs(client.backendId, config ?? "", "one", id),
    queryFn: async () => readJson<ProofView>(await client.request(withConfig(`/api/redteam/proofs/${encodeURIComponent(id)}`, config))),
    staleTime: 5_000, retry: noRetryOn4xx,
  });
}

export interface FixInput { source: FixSource; text: string; previous?: string; summary?: string }
export function useRecordFix(id: string) {
  const { client } = useBackendApi();
  const config = useRedteamConfig();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (input: FixInput) => readJson<ProofView>(await client.request(withConfig(`/api/redteam/proofs/${encodeURIComponent(id)}/fix`, config), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })),
    onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.redteamProofs(client.backendId) }),
  });
}

/** Starts reproduce or re-attack as a console job. */
export function useStartProofJob() {
  const start = useStartRedteamJob();
  const config = useRedteamConfig();
  return { ...start, start: (proof: ProofJob) => start.mutateAsync({ ...(config ? { config } : {}), kind: "proof", proof }) };
}
