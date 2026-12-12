import { useMutation, useQuery } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { ApiError } from "@/lib/api-error";
import { queryKeys } from "@/queries";
import { withConfig } from "../model";
import type { BuilderOptions, BuilderPreview, DiscoverResult, FormTarget, ImportedEntries, LoadedConfig, SampleResult, SetupFormState, TestTargetResult } from "./types";

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}

const postJson = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function useBuilderOptions() {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamSetupOptions(client.backendId, "builder"),
    queryFn: async () => readJson<BuilderOptions>(await client.request("/api/redteam/setup/options")),
    staleTime: Infinity,
  });
}

/** An existing config as form state (`config`, else the default redteam.yaml). A missing file (404) is not an error: the form starts empty. */
export function useLoadedConfig(config: string | undefined, enabled = true) {
  const { client } = useBackendApi();
  return useQuery({
    queryKey: queryKeys.redteamSetupLoad(client.backendId, config ?? ""),
    queryFn: async () => {
      const response = await client.request(withConfig("/api/redteam/setup/load", config));
      if (response.status === 404) return null;
      return readJson<LoadedConfig>(response);
    },
    enabled,
    staleTime: Infinity,
    retry: false,
  });
}

export function useBuilderPreview() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (form: SetupFormState) => readJson<BuilderPreview>(await client.request("/api/redteam/setup/preview", postJson(form))) });
}

export function useBuilderSave() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (body: SetupFormState & { output: string; overwrite?: boolean }) => readJson<{ path: string; yaml: string }>(await client.request("/api/redteam/setup", postJson(body))) });
}

export function useTestTarget() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (target: FormTarget) => readJson<TestTargetResult>(await client.request("/api/redteam/setup/test-target", postJson({ target }))) });
}

export function useDiscoverTarget() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (target: FormTarget) => readJson<DiscoverResult>(await client.request("/api/redteam/setup/discover", postJson({ target }))) });
}

/** Parses an uploaded policy or intent file (CSV, TSV, JSON, JSONL, YAML) on the server, with the rules of `policy: { file }`. */
export function useImportEntries() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (body: { kind: "policy" | "intent"; name: string; text: string }) => readJson<ImportedEntries>(await client.request("/api/redteam/setup/import-entries", postJson(body))) });
}

/** One planned test's payload under one strategy, rendered offline; with `target` it is also sent once to that reply target. */
export function useSamplePayload() {
  const { client } = useBackendApi();
  return useMutation({ mutationFn: async (body: { form: SetupFormState; testId: string; strategy: string; target?: string }) => readJson<SampleResult>(await client.request("/api/redteam/setup/sample", postJson(body))) });
}
