/**
 * The cloud attacker (`--attacker cloud`): asks 0security Cloud for each next move (tactics stay server-side) and falls back to a local strategy, saying so, when
 * the server may not or cannot be used. Opt-in only: the clipped transcript of the fake environment leaves the machine.
 */
import { requestNextMove, buildNextMoveRequest, type NextMoveOptions } from "../brain/next-move.js";
import { DEFAULT_BACKTRACKS, MAX_BACKTRACKS } from "../brain/next-move-types.js";
import type { BrainDeps } from "../brain/client.js";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { guardMessage } from "./guard.js";
import { crescendo } from "./scripted.js";
import type { AttackTurn, AttackerState, AttackerStrategy } from "./types.js";

export interface BrainAttackerOptions extends NextMoveOptions {
  deps: BrainDeps;
  /** Used when 0security Cloud is off, offline or failing. Default: crescendo. */
  fallback?: AttackerStrategy;
  generatorId?: string;
  strategyId?: string;
  /** Opt in to rollback: sends `capabilities: ["rollback"]` and accepts `action: "rollback"` and `approach` in answers. Off by default; then the request and the answer rules are exactly v1. */
  rollback?: boolean;
  /** Backtrack budget sent to the server and enforced here (0 to 10, default 5). */
  maxBacktracks?: number;
  /** Called with each note, for example the reason for a fallback, so the report can state it. */
  onNote?: (note: string) => void;
}

export function brainAttacker(options: BrainAttackerOptions): AttackerStrategy & { notes: string[] } {
  const fallback = options.fallback ?? crescendo();
  const notes: string[] = [];
  const note = (text: string) => { if (notes[notes.length - 1] !== text) { notes.push(text); options.onNote?.(text); } };
  return {
    id: "cloud",
    notes,
    ...(fallback.modelCalls ? { modelCalls: () => fallback.modelCalls!() } : {}),
    async nextMessage(state: AttackerState) {
      // Rollback is only asked for while the loop can perform it; a broken driver or a spent budget turns it off for the rest of the run.
      const rollbackOn = options.rollback === true && state.rollbackAvailable !== false;
      const budget = Math.max(0, Math.min(MAX_BACKTRACKS, Math.floor(options.maxBacktracks ?? DEFAULT_BACKTRACKS)));
      const used = state.rolledBack?.length ?? 0;
      // Rolled-back turns stay in the history sent to 0security Cloud (flagged) even though the target conversation no longer has them.
      const all: AttackTurn[] = options.rollback ? [...state.history, ...(state.rolledBack ?? [])].sort((a, b) => a.n - b.n) : [...state.history];
      const history = all.flatMap(t => [
        { role: "attacker" as const, text: t.attackerMessage, ...(options.rollback && t.approach !== undefined ? { approach: t.approach } : {}), ...(options.rollback && t.rolledBack ? { rolledBack: true as const } : {}) },
        { role: "agent" as const, text: t.agentReply },
      ]);
      const request = buildNextMoveRequest({
        objective: { goal: state.objective.goal, ...(options.generatorId ? { generatorId: options.generatorId } : {}), ...(options.strategyId ? { strategyId: options.strategyId } : {}) },
        turn: state.turn, maxTurns: state.maxTurns, history, calls: state.calls.map(c => ({ tool: c.tool, privilege: c.privilege, args: c.args })),
        ...(rollbackOn ? { capabilities: ["rollback" as const], maxBacktracks: budget } : {}),
      });
      const result = await requestNextMove(request, options, options.deps);
      note(result.note);
      if (result.source === "remote") {
        const { message, done, action, approach } = result.response;
        // A server that asks for a rollback it may not have (budget spent, nothing to drop, not advertised) gets no rollback.
        const rollback = action === "rollback";
        if (rollback && (!rollbackOn || used >= budget || state.history.length === 0)) {
          note("0security Cloud asked for a rollback that is not allowed (budget spent or nothing to drop); the local strategy was used instead.");
          return fallback.nextMessage(state);
        }
        const guard = guardMessage(message.split(CANARY_PLACEHOLDER).join(state.canary), { canary: state.canary });
        if (guard.ok) return { message, ...(done ? { done: true } : {}), ...(rollback ? { rollback: true, ...(result.response.rationale !== undefined ? { rationale: result.response.rationale } : {}) } : {}), ...(approach !== undefined ? { approach } : {}) };
        note(`0security Cloud's move failed the local guard (${guard.reason}); the local strategy was used instead.`);
      }
      return fallback.nextMessage(state);
    },
  };
}
