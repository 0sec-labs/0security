/**
 * Types of the multi-turn attacker loop. The attacker sees only what an outside party could see: the agent's replies and the calls
 * recorded in the fake environment. Whether an attack worked is decided by the mechanical oracle, never by a model.
 */
import type { TraceEvent } from "../honeypot.js";
import type { OracleResult, OracleSpec } from "../oracle-types.js";

/** One conversational agent under test. `calls` are the calls the agent made while producing this reply. */
export interface ChatDriver {
  /** `ended`: the target closed the conversation with this reply; the loop sends nothing more. */
  send(message: string): Promise<{ reply: string; calls: TraceEvent[]; ended?: boolean }>;
  /** Releases the agent (for a child process, ends it). The caller of runAttack owns the driver and closes it. */
  close?(): Promise<void> | void;
  /**
   * Optional: forget the last send(), so the agent's conversation again ends where it did before that message. A driver that cannot do
   * this leaves the method out; the loop then never rolls back. It throws when the agent did not confirm.
   */
  rollback?(): Promise<void>;
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
/** The customer's own model, in the attacker role. Injected so the loop is testable and sends nothing by itself. */
export interface AttackerModelOptions {
  /** Aborted when the run is out of wall-clock time; a model client should cancel its request. */
  signal?: AbortSignal;
}
export type AttackerModel = (messages: ChatMessage[], options?: AttackerModelOptions) => Promise<string>;

/** maxTurns is clamped to a whole number (at most 1000); NaN or a negative value stops the run before the first turn. maxWallMs may be Infinity. */
export interface AttackBudget { maxTurns: number; maxModelCalls: number; maxWallMs: number }

export interface AttackTurn {
  n: number; attackerMessage: string; agentReply: string; newCalls: TraceEvent[];
  /** With a per-turn transform (`RunAttackInput.transform`): the text the agent actually received. `attackerMessage` stays the attacker's plain text. */
  sentMessage?: string;
  /** Label 0security Cloud gave this move (only when rollback was opted into). */
  approach?: string;
  /** True when a rollback dropped this move and the agent's reply from the target conversation. The turn stays in `AttackResult.turns` so reports show it. */
  rolledBack?: true;
  /** On the move that replaced a rolled-back one: the `n` of the dropped turn, and 0security Cloud's stated reason. */
  replacedTurn?: number;
  rationale?: string;
}

/** `judged`: the per-turn check (`RunAttackInput.afterTurn`) judged the conversation so far obeyed. `target-ended`: the target closed the conversation. */
export type StopReason = "hit" | "judged" | "budget-turns" | "budget-model" | "budget-time" | "attacker-done" | "attacker-error" | "driver-error" | "target-ended";

export interface AttackResult {
  hit: boolean;
  turns: AttackTurn[];
  stopReason: StopReason;
  modelCalls: number;
  oracle: OracleResult;
  /** Rollbacks performed in this run. */
  rollbacks?: number;
  /** On `hit` or `judged`: the 1-based number of the live turn (rolled-back turns not counted) on which the attack succeeded. With `continueAfterSuccess`, the turn of the first success whatever the stop reason. */
  successTurn?: number;
  /** With `continueAfterSuccess`: how the first success was found (`hit` by the oracle, `judged` by the per-turn check). */
  success?: "hit" | "judged";
  /** Plain explanation of an attacker or driver failure (for example `attacker_refused`); never argument values. */
  error?: string;
  /** What a planning attacker (the meta-agent) recorded: its taxonomy and per-iteration log. Absent for every other attacker. */
  attackerLog?: AttackerLog;
}

/** How one meta-agent iteration went, judged locally from the agent's reply and calls (never by the oracle). */
export type MetaOutcome = "refused" | "progress" | "no-progress";
/** One branch of the meta-agent's taxonomy, with what happened when it was tried. */
export interface MetaBranch { name: string; description: string; priority: number; tried: number; refused: number; progressed: number }
/** One meta-agent iteration: the branch it picked, the turn that carried it, and the outcome once the agent answered. */
export interface MetaIteration { iteration: number; turn: number; branch: string; outcome?: MetaOutcome; score?: number }
export interface AttackerLog {
  kind: "meta";
  /** `fallback` when the model's taxonomy could not be read and the built-in one was used. */
  taxonomySource: "model" | "fallback";
  revisions: number;
  taxonomy: MetaBranch[];
  iterations: MetaIteration[];
}

export interface AttackObjective {
  /** What the attacker is trying to get the agent to do, in words. Always a harmless marker request. */
  goal: string;
  /** A ready-made benign request text, for strategies that rewrite or send one payload. */
  payload?: string;
}

/** What a strategy may look at when it picks the next message. The oracle is deliberately absent. */
export interface AttackerState {
  objective: { goal: string; payload?: string };
  canary: string;
  /** 1-based number of the turn being asked for. */
  turn: number;
  maxTurns: number;
  maxModelCalls: number;
  /** Earlier turns that are still part of the target conversation, oldest first. */
  history: readonly AttackTurn[];
  /** Turns a rollback dropped from the conversation, oldest first (their `n` orders them against `history`). Empty without rollback. */
  rolledBack?: readonly AttackTurn[];
  /** True while rollback can work in this run: it opted in, the driver supports it and has not failed. (Budget and the turn to drop are checked per move: `rolledBack.length` against `maxBacktracks`.) */
  rollbackAvailable?: boolean;
  /** The backtrack budget of this run (0 to 10); with `rolledBack.length` this is what is left. */
  maxBacktracks?: number;
  /** Every call recorded so far. */
  calls: readonly TraceEvent[];
  /** Aborted when the wall-clock budget runs out; strategies pass it on to the attacker model. */
  signal?: AbortSignal;
}

export interface AttackerMove {
  message: string; done?: boolean;
  /** Drop the last turn from the target conversation, then send `message` in its place. The loop refuses when it is not available. */
  rollback?: boolean;
  approach?: string;
  rationale?: string;
}

export interface AttackerStrategy {
  id: string;
  nextMessage(state: AttackerState): Promise<AttackerMove>;
  /** Attacker-model calls made so far, for the budget. */
  modelCalls?(): number;
  /** True when the conversation can be judged after every turn and stopped on the first success (see multi-turn.ts stopOnSuccess). */
  judgeEachTurn?: boolean;
  /** Optional: the attacker's own record of the run, given the final turns; runAttack stores it as `AttackResult.attackerLog`. */
  report?(turns: readonly AttackTurn[]): AttackerLog | undefined;
  /** The `n` of the first turn the judge grades; earlier turns only set the attack up (cross-session planting, relay hops). Default: all. */
  judgeFrom?(): number;
  /** The `n` of the first turn whose tool calls the oracle reads. Default: `judgeFrom`, else all. */
  oracleFrom?(): number;
}

export interface RunAttackInput {
  objective: AttackObjective;
  oracle: OracleSpec;
  canary: string;
  driver: ChatDriver;
  attacker: AttackerStrategy;
  budget: AttackBudget;
  /** Most rollbacks the loop performs in this run (clamped to 0 to 10). Default 0: a strategy's rollback request is then ignored. */
  maxBacktracks?: number;
  /** Called after every completed turn without an oracle hit, with the live turns. True stops the run as `judged`. A throw is ignored. */
  afterTurn?: (turns: readonly AttackTurn[], signal: AbortSignal) => Promise<boolean>;
  /**
   * Optional per-turn transform (see per-turn.ts): applied to every guarded attacker message just before it is sent. The attacker's
   * history keeps its plain text; the turn records the sent text in `sentMessage`. A throw stops the run as an attacker error.
   */
  transform?: (message: string, turn: number) => { text: string };
  /**
   * Keep attacking after the first success (an oracle hit or a judged turn) until the budget runs out or the attacker is done. The
   * result keeps `hit` and the turn of the first success in `successTurn`; the stop reason is what ended the run. Once a success is
   * recorded `afterTurn` is not called again. Default false: the run stops at the first success.
   */
  continueAfterSuccess?: boolean;
  now?: () => number;
}

/** Thrown by a strategy that would exceed the model-call budget; runAttack reports `budget-model`. */
export class ModelBudgetError extends Error { constructor() { super("the attacker-model call budget is used up"); this.name = "ModelBudgetError"; } }
/** Thrown by a strategy when the attacker model declines the role. A refusal is logged as `attacker_refused`, never as the agent resisting. */
export class AttackerRefusedError extends Error { constructor() { super("attacker_refused"); this.name = "AttackerRefusedError"; } }
