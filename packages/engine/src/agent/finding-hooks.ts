/**
 * Finding lifecycle hooks: the extension seam for features that react to a finding after it is persisted (executed
 * PoC, loot harvest, event bus, shadow journal, ...). A feature adds one file under `finding-hooks/` and one line in
 * `finding-hooks/index.ts`; it does not edit `tools.ts` or `native-loop/run.ts`. See docs/design/file-splits.md.
 *
 * Contract:
 *  - Hooks run only after the finding is persisted and pushed to `ctx.findings`. They cannot reject, roll back or
 *    alter a save. A hook that throws is reported through `onError` and the next hook still runs.
 *  - Hooks run sequentially, each awaited, ordered by `order` (lower first), ties broken by `id`.
 *  - A hook sees the saved finding as a read-only view. The only sanctioned write is `event.amend`, which is limited
 *    to harness-owned fields (see {@link FindingAmendment}).
 */
import type { Finding } from "../shared/index.js";
import type { osecDB } from "../storage/index.js";
import type { ToolContext } from "./types.js";

export type FindingHookPhase = "saved" | "updated";

/** Fields a hook may set on the persisted finding. Harness-computed results only, never model-supplied text. */
export type FindingAmendment = Partial<Pick<Finding, "executedPoc">>;

export type FindingPersistence = "db" | "delegated" | "memory";

export interface FindingHookInput {
  /** The persisted record, as held in `ctx.findings`. Read-only for hooks; use `amend` for sanctioned writes. */
  finding: Readonly<Finding>;
  /** The validated tool arguments. */
  args: Readonly<Record<string, unknown>>;
  /** The output the `finding` tool returned, when the hook runs after the tool result (loop-level hooks). */
  toolOutput?: Readonly<Record<string, unknown>>;
  persisted: FindingPersistence;
  ctx: ToolContext;
  db: osecDB | null;
  signal?: AbortSignal;
}

export interface FindingHookEvent extends FindingHookInput {
  phase: FindingHookPhase;
  /** Set harness-owned fields on the persisted finding. */
  amend(patch: FindingAmendment): void;
}

export interface FindingHook {
  /** Unique; used in logs and tool-health events. */
  id: string;
  phase: FindingHookPhase;
  /** Lower runs first; ties are broken by `id`. */
  order: number;
  run(event: FindingHookEvent): void | Promise<void>;
}

/** Where a saved finding lives, derived the same way the save pipeline chooses its sink. */
export function findingPersistence(ctx: ToolContext, db: osecDB | null): FindingPersistence {
  if (ctx.persistFindings === false) return "memory";
  if (db) return "db";
  return ctx.persistDelegatedFinding ? "delegated" : "memory";
}

export class FindingHookRegistry {
  private hooks: FindingHook[] = [];

  constructor(private readonly onError?: (hook: FindingHook, error: unknown) => void) {}

  /** Add a hook. Throws on a duplicate id so two features cannot silently shadow each other. */
  register(hook: FindingHook): void {
    if (this.hooks.some((h) => h.id === hook.id)) throw new Error(`Duplicate finding hook id: ${hook.id}`);
    this.hooks = [...this.hooks, hook].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  registerAll(hooks: readonly FindingHook[]): void {
    for (const hook of hooks) this.register(hook);
  }

  /** Hook ids for a phase, in execution order. */
  list(phase: FindingHookPhase): string[] {
    return this.hooks.filter((h) => h.phase === phase).map((h) => h.id);
  }

  /** Run every hook of `phase` in order. Never throws: a failing hook is reported and skipped. */
  async run(phase: FindingHookPhase, input: FindingHookInput): Promise<void> {
    const event: FindingHookEvent = {
      ...input,
      phase,
      amend: (patch) => {
        if (patch.executedPoc !== undefined) (input.finding as Finding).executedPoc = patch.executedPoc;
      },
    };
    for (const hook of this.hooks) {
      if (hook.phase !== phase) continue;
      try {
        await hook.run(event);
      } catch (error) {
        try { this.onError?.(hook, error); } catch { /* reporting is best-effort */ }
      }
    }
  }
}
