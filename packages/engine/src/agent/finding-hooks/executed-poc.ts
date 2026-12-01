import { executePocForFinding } from "../../executed-poc/run.js";
import type { Finding } from "../../shared/index.js";
import type { FindingHook } from "../finding-hooks.js";

/**
 * After a high or critical finding is saved, try its PoC in the sandbox and store the outcome next to it. Harness
 * code only: the model cannot call this or set the result. Best-effort: a failure here never blocks the save.
 */
export const executedPocHook: FindingHook = {
  id: "executed-poc",
  phase: "saved",
  order: 100,
  async run({ finding, ctx, db, signal, amend }) {
    const runtime = ctx.executedPoc;
    if (!runtime || !db || ctx.persistFindings === false) return;
    try {
      const record = await executePocForFinding({ finding: finding as Finding, folder: ctx.scopePath, runtime, ...(signal ? { signal } : {}) });
      if (!record) return;
      db.setFindingExecutedPoc(finding.id, record);
      amend({ executedPoc: record });
    } catch {
      /* the finding stays as saved, with no executed-PoC record */
    }
  },
};
