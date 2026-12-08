import type { Finding } from "../../shared/index.js";
import type { osecDB } from "../../storage/index.js";
import type { ToolContext, ToolResult } from "../types.js";

export function updateFinding(args: Record<string, unknown>, ctx: ToolContext, db: osecDB | null): ToolResult {
  const id = args.finding_id as string;
  const status = args.status as Finding["status"];
  if (!id || typeof id !== "string") {
    return { success: false, output: null, error: "finding_id is required" };
  }
  if (!status || typeof status !== "string") {
    return { success: false, output: null, error: "status is required" };
  }

  const finding = ctx.findings.find((f) => f.id === id);
  if (ctx.updateDelegatedFinding) {
    const res = ctx.updateDelegatedFinding(id, status);
    if (!res.success) {
      return { success: false, output: null, error: res.error };
    }
    if (finding) {
      finding.status = status;
    }
    return { success: true, output: { message: res.message } };
  }

  if (db && ctx.persistFindings !== false) {
    const dbFinding = db.getFinding(id);
    if (!dbFinding) {
      return { success: false, output: null, error: `Finding not found: ${id}` };
    }
    try {
      db.updateFindingStatus(id, status);
      // A rejection keeps its reason in the triage note, where `findings show` and `findings list --rejected` read it.
      const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 500) : "";
      if (status === "false-positive" && reason) {
        db.setRejectionNote(id, reason);
        if (finding && !finding.triageNote) finding.triageNote = reason;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: null, error: `Failed to update finding in database: ${msg}` };
    }
    if (finding) {
      finding.status = status;
    }
    return { success: true, output: { message: `Finding ${id} updated to ${status}` } };
  }

  if (finding) {
    finding.status = status;
    return { success: true, output: { message: `Finding ${id} updated to ${status}` } };
  }

  return { success: false, output: null, error: `Finding not found: ${id}` };
}
