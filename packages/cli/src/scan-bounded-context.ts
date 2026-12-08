import { MAX_CONTEXT_FILE_CHARS, MAX_CONTEXT_TOTAL_CHARS, type SteeringFile } from "@0/engine/shared";
import { z } from "zod";

export const boundedContextSchema = z.array(z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  text: z.string().max(MAX_CONTEXT_FILE_CHARS),
}).strict()).min(1).max(60)
  .refine(files => files.reduce((total, file) => total + file.text.length, 0) <= MAX_CONTEXT_TOTAL_CHARS, "Review context is too large");

export function boundedSteeringContext(files: readonly SteeringFile[]): SteeringFile[] {
  const bounded: SteeringFile[] = [];
  let remaining = MAX_CONTEXT_TOTAL_CHARS;
  for (const file of files) {
    if (!remaining || bounded.length === 60) break;
    const name = file.name.split(/[\\/]/).at(-1)!.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "context";
    const text = file.text.slice(0, Math.min(MAX_CONTEXT_FILE_CHARS, remaining));
    bounded.push({ name, text });
    remaining -= text.length;
  }
  return bounded;
}
