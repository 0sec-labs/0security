import { eventBus } from "../../events/bus.js";
import type { Finding } from "../../shared/index.js";
import { formatFindingTailLine } from "../coordinator-rails.js";
import type { FindingHook } from "../finding-hooks.js";
import type { ShadowJournal } from "../journal/shadow.js";

/**
 * What the loop owns and the loop-level finding hooks need: closures over the bus, the shadow journal, the caller's
 * sinks and the turn counter. The loop registers these per run on its own registry and runs the `saved` phase right
 * after the `finding` tool result, which is where these ran before they were hooks.
 */
export interface LoopFindingHookDeps {
  suppressFindingEvents?: boolean;
  shadowJournal: ShadowJournal;
  onFindingSaved?: (finding: Finding) => void | Promise<void>;
  onEvent?: (eventType: string, payload: Record<string, unknown>) => void;
  coordinatorRailsEnabled: boolean;
  turn: () => number;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

export function loopFindingHooks(deps: LoopFindingHookDeps): FindingHook[] {
  return [
    {
      // Bus event: finding_ingested, so downstream sinks (cloud relay, dashboard) see the finding at creation time.
      // `input.confidence` is the hybrid value the `finding` tool stamped back onto the call args (see
      // agent/finding-confidence.ts), not the raw LLM-reported number.
      id: "finding-ingested-event",
      phase: "saved",
      order: 300,
      run({ args: input, toolOutput }) {
        const f = toolOutput;
        const confidence =
          typeof input.confidence === "number" && Number.isFinite(input.confidence) ? input.confidence : undefined;
        if (!deps.suppressFindingEvents && f?.message === "Finding saved") eventBus.emit("finding_ingested", {
          finding_id: typeof f?.id === "string" ? f.id : typeof f?.findingId === "string" ? f.findingId : undefined,
          severity: typeof input.severity === "string" ? input.severity : undefined,
          title: typeof input.title === "string" ? input.title : undefined,
          description: typeof input.description === "string" ? input.description : undefined,
          category: typeof input.category === "string" ? input.category : undefined,
          confidence,
          evidence_request: text(input.evidence_request),
          evidence_response: text(input.evidence_response),
          evidence_analysis: text(input.evidence_analysis),
          source_path: text(input.source_path),
          source_start_line:
            typeof input.source_start_line === "number" && Number.isInteger(input.source_start_line)
              ? input.source_start_line
              : undefined,
          source_end_line:
            typeof input.source_end_line === "number" && Number.isInteger(input.source_end_line)
              ? input.source_end_line
              : undefined,
          poc_steps: text(input.poc_steps),
          verification_spec: text(input.verification_spec),
        });
      },
    },
    {
      // Shadow journal: record the finding (#494) as a first-class entry so a rehydrated context sees confirmed
      // findings without replaying the whole tool stream.
      id: "finding-shadow-journal",
      phase: "saved",
      order: 310,
      run({ args: input, toolOutput }) {
        deps.shadowJournal.append({ kind: "finding", finding: { ...(toolOutput ?? {}), ...input } });
      },
    },
    {
      // Accepted-finding callback: exposes the persisted finding (not the proposed tool arguments) to an optional
      // external sink. External sinks must not make a successfully-saved local finding fail.
      id: "finding-saved-callback",
      phase: "saved",
      order: 320,
      async run({ finding }) {
        try {
          await deps.onFindingSaved?.(finding as Finding);
        } catch {
          // swallowed on purpose
        }
      },
    },
    {
      // Live findings tail (data path for a `tail -f findings.md`-style view). Gated on the coordinator-rails flag;
      // one sanitized single-line summary through `onEvent` as each finding lands. Best-effort.
      id: "finding-tail-line",
      phase: "saved",
      order: 330,
      run({ finding }) {
        if (!deps.coordinatorRailsEnabled) return;
        try {
          const tailLine = formatFindingTailLine(finding as Finding);
          if (tailLine) {
            deps.onEvent?.("findings_tail", { turn: deps.turn(), findingId: finding.id, line: tailLine });
          }
        } catch {
          /* findings tail is best-effort, never blocks the loop */
        }
      },
    },
  ];
}
