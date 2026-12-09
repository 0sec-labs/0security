import { z } from "zod";
import type { VerifyPromptFinding } from "@0/engine/shared";
import type { ConsoleClient } from "../console-client.js";
import { remotePiVerificationInput, remotePiVerificationResult } from "../remote-pi-verification.js";
import type { PiVerificationOutcome } from "./verify-pi.js";

const session = z.object({ session: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }) });
const response = z.object({ verification: remotePiVerificationResult });

function verifiedOutcome(verification: z.infer<typeof remotePiVerificationResult>, budget: number): PiVerificationOutcome {
  const { evidence, ...result } = verification;
  if ((result.costUsd ?? 0) > budget) {
    return { costUsd: result.costUsd, tokens: result.tokens, budgetExhausted: true, error: "Engine verification exceeded the supplied budget." };
  }
  const paths = evidence?.lines.map(([path]) => path);
  if (paths && new Set(paths).size !== paths.length) throw new Error("The engine returned duplicate source paths.");
  return { ...result, ...(evidence ? { evidence: { head: evidence.head,
    lines: new Map(evidence.lines), ...(evidence.excerpts ? { excerpts: new Map(evidence.excerpts) } : {}) } } : {}) };
}

export async function verifyOnAttachedPi(input: {
  client: ConsoleClient; folder: string; findings: readonly VerifyPromptFinding[];
  model?: string; provider?: string; reasoning?: string; budget: number; timeoutMs: number; signal?: AbortSignal;
}): Promise<PiVerificationOutcome> {
  const { client, folder, findings, model, provider, reasoning, budget, signal } = input;
  const payload = remotePiVerificationInput.safeParse({ findings, timeoutMs: Math.min(25_000, Math.max(1, Math.floor(input.timeoutMs))) });
  if (!payload.success) return { tokens: 0, costUsd: 0, error: "Engine verification requires bounded findings with cited source paths." };
  let sessionId: string | undefined;
  let route: string | undefined;
  let dispatched = false;
  try {
    const runtime = { model, providerId: provider, reasoningEffort: reasoning };
    const { session: { id } } = session.parse(await client.request("POST", "/api/console/sessions",
      { title: "Pinned source verification", runtime, costCeilingUsd: budget }, signal));
    sessionId = id;
    route = `/api/console/sessions/${id}`;
    await client.request("PATCH", `${route}/configuration`, { workspacePath: folder }, signal);
    if (signal?.aborted) return { tokens: 0, costUsd: 0, error: "Verification cancelled." };
    dispatched = true;
    const { verification } = response.parse(await client.request(
      "POST", `${route}/source-review/verify`, payload.data, signal,
    ));
    return verifiedOutcome(verification, budget);
  } catch (error) {
    if (dispatched && sessionId && !signal?.aborted) {
      try {
        const status = z.object({ state: z.literal("complete"), verification: remotePiVerificationResult }).parse(await client.request(
          "GET", `/api/console/saved/${sessionId}/source-review/verify-status`, undefined, AbortSignal.timeout(2000),
        ));
        return verifiedOutcome(status.verification, budget);
      } catch { /* A missing or unsettled receipt never authorizes another inference request. */ }
    }
    return { ...(dispatched ? { costUnknown: true as const } : { costUsd: 0, tokens: 0 }),
      error: signal?.aborted ? "Verification cancelled." : dispatched && sessionId ? `Engine verification receipt unavailable for session ${sessionId}.`
        : error instanceof Error ? error.message : String(error) };
  } finally {
    if (route) await client.request("POST", `${route}/delete`, {}, AbortSignal.timeout(2000)).catch(() => undefined);
  }
}
