import { UNIT_KINDS } from "@0/engine";
import { z } from "zod";

export const ATTACHED_BATCH_CAP_CAPABILITY = "source-review-batch-cap-v1";
export const REMOTE_BATCH_FILES_CAPABILITY = "source-review-remote-batch-files-v1";
export const REMOTE_BATCH_CAPABILITY = "source-review-remote-batches-v1";
export const remoteBatchPlanInput = z.object({
  version: z.literal(1),
  mode: z.enum(["auto", "on"]),
  batchSize: z.number().int().min(1).max(100),
  files: z.array(z.string().min(1).max(256).refine(path => !/[\\\x00-\x1f\x7f]/.test(path) && !/^[A-Za-z]:/.test(path)
    && path.split("/").every(segment => segment && segment !== "." && segment !== ".."))).min(1).max(5000)
    .refine(files => new Set(files).size === files.length).optional(),
}).strict();

const unit = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(UNIT_KINDS),
  path: z.string().min(1).max(1024),
  startLine: z.number().int().positive().optional(),
  name: z.string().max(1024).optional(),
  files: z.array(z.string().min(1).max(256)).min(1).max(40).optional(),
}).strict();
const batch = z.object({
  index: z.number().int().nonnegative(),
  units: z.array(unit).min(1).max(1000),
  module: z.string().max(1024).optional(),
}).strict();

export const remoteBatchPlan = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("single") }).strict(),
  z.object({
    mode: z.literal("batched"), head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    summary: z.string().max(4096), batches: z.array(batch).min(1).max(500),
  }).strict(),
]);
