import { z } from "zod";
import { ImpactAssessmentSchema } from "@0/engine/shared";
import { RECORD_LOADS, osecDB, runOnRecord, type FindingsRecordStore } from "@0/engine/storage";

interface FindingImpactRequestOptions { dbPath?: string; db?: osecDB }
type Reply = { status: number; data: unknown };
type Parsed = { reply: Reply } | { findingId: string; assessment: z.infer<typeof ImpactAssessmentSchema> | null };

function parseFindingImpactRequest(pathname: string, method: string, input: unknown): Parsed | null {
  const match = /^\/api\/findings\/([^/]+)\/impact-assessment$/.exec(pathname);
  if (!match) return null;
  if (method !== "POST" && method !== "DELETE") return { reply: { status: 405, data: { error: "Use POST to update or DELETE to clear a business impact assessment." } } };
  try {
    const findingId = z.string().trim().min(1).max(160).parse(decodeURIComponent(match[1]!));
    if (/[\x00-\x1f\x7f]/.test(findingId)) throw new Error("Invalid finding ID.");
    if (method === "DELETE") {
      if (input !== undefined) z.object({}).strict().parse(input);
      return { findingId, assessment: null };
    }
    // Shared validation strips extensions for model outputs; this mutation endpoint is closed.
    return { findingId, assessment: { ...ImpactAssessmentSchema.strict().parse(input), assessment_source: "provided" } };
  } catch (error) {
    return { reply: { status: 400, data: { error: error instanceof Error ? error.message : "Invalid impact assessment." } } };
  }
}

function reply(findingId: string, assessment: unknown, updated: boolean): Reply {
  return updated ? { status: 200, data: { findingId, impactAssessment: assessment } } : { status: 404, data: { error: "Finding was not found in this engine." } };
}

/** Called after engine authentication; request data never chooses storage or execution authority. */
export function handleFindingImpactRequest(pathname: string, method: string, input: unknown, options: FindingImpactRequestOptions): Reply | null {
  const parsed = parseFindingImpactRequest(pathname, method, input);
  if (!parsed || "reply" in parsed) return parsed?.reply ?? null;
  const db = options.db ?? new osecDB(options.dbPath);
  try {
    return reply(parsed.findingId, parsed.assessment, db.updateFindingImpactAssessment(parsed.findingId, parsed.assessment));
  } finally { if (!options.db) db.close(); }
}

/**
 * The same route with a shared database: the edit is made on the shared record, whichever replica found the finding.
 * The assessment then belongs to the record, so the finding's own database publishing it again does not undo it.
 */
export async function handleFindingImpactOnRecord(pathname: string, method: string, input: unknown, store: FindingsRecordStore): Promise<Reply | null> {
  const parsed = parseFindingImpactRequest(pathname, method, input);
  if (!parsed || "reply" in parsed) return parsed?.reply ?? null;
  const updated = await runOnRecord(store, RECORD_LOADS.finding(parsed.findingId), db => db.updateFindingImpactAssessment(parsed.findingId, parsed.assessment));
  return reply(parsed.findingId, parsed.assessment, updated);
}
