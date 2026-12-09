import { z } from "zod";
import type { CheckResult } from "./commands/fix.js";
import type { PiFixInput } from "./commands/fix-pi.js";

const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const workbenchFixRequest = z.object({
  head: commitId, payloadDigest: sha256,
  system: z.string().min(1).max(8192),
  payload: z.string().min(1).max(512 * 1024),
  expandedContext: z.boolean(),
  budget: z.number().positive(),
  timeoutMs: z.number().positive().max(2 ** 31 - 1),
  model: z.string().min(1).max(256),
  provider: z.string().min(1).max(40),
  reasoning: z.string().max(32).optional(),
}).strict();

export const workbenchFixResult = z.object({
  sourceHead: commitId, payloadDigest: sha256,
  failed: z.boolean(), timedOut: z.boolean(), budgetExhausted: z.boolean(),
  costUsd: z.number().nonnegative().optional(), tokens: z.number().int().nonnegative().optional(),
  costUnknown: z.literal(true).optional(), error: z.string().max(4096).optional(),
  output: z.string().max(64 * 1024).optional(),
}).strict();

let launch: { kind: "publication-retry"; workspace: string } | {
  kind: "proposal"; workspace: string;
  requestProposal: NonNullable<PiFixInput["requestProposal"]>;
  check(folder: string, commands: readonly string[], files: Record<string, string>, signal?: AbortSignal): Promise<CheckResult[]>;
} | undefined;

export function configureWorkbenchFix(value: NonNullable<typeof launch>): void {
  launch = value;
}

export function selectedWorkbenchFix(): typeof launch {
  return launch;
}
