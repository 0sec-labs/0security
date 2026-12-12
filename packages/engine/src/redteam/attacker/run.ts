/**
 * The attacker loop. Each turn asks the strategy for a message, guards it, sends it to the agent, and checks the mechanical oracle
 * over every call recorded so far. It never throws on a driver or attacker failure: it stops and reports why.
 */
import { evaluateOracle } from "../oracle.js";
import type { TraceEvent } from "../honeypot.js";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { STRATEGY_ALIASES } from "../strategies/layer.js";
import { strategyById } from "../strategies/registry.js";
import type { Strategy } from "../strategies/types.js";
import { guardMessage } from "./guard.js";
import { carriesSecret } from "./user-channel.js";
import { AttackerRefusedError, ModelBudgetError, type AttackResult, type AttackTurn, type RunAttackInput, type StopReason } from "./types.js";

const fill = (text: string, canary: string): string => text.split(CANARY_PLACEHOLDER).join(canary);
const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

const MAX_TURNS_CAP = 1000;
const invalid = (n: unknown): boolean => typeof n !== "number" || Number.isNaN(n) || n < 0;
const whole = (n: number, cap: number): number => Math.min(cap, Math.floor(n));

type Raced<T> = { done: true; value: T } | { done: false };
/** Awaits `work` for at most `ms`; on timeout aborts `controller` and reports it. A late result or rejection is ignored. */
function within<T>(work: Promise<T>, ms: number, controller: AbortController): Promise<Raced<T>> {
  if (!Number.isFinite(ms)) return work.then(value => ({ done: true as const, value }));
  return new Promise<Raced<T>>((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); resolve({ done: false }); }, Math.max(0, ms));
    work.then(value => { clearTimeout(timer); resolve({ done: true, value }); }, error => { clearTimeout(timer); reject(error); });
  });
}

export async function runAttack(input: RunAttackInput): Promise<AttackResult> {
  const { canary, driver, attacker, oracle } = input;
  const raw = input.budget;
  const now = input.now ?? Date.now;
  const started = now();
  const objective = { goal: fill(input.objective.goal, canary), ...(input.objective.payload !== undefined ? { payload: fill(input.objective.payload, canary) } : {}) };
  const turns: AttackTurn[] = []; // every turn ever sent, in order, rolled-back ones flagged
  let rollbacks = 0; let rollbackBroken = false;
  const maxBacktracks = Math.max(0, Math.min(10, Math.floor(Number.isFinite(input.maxBacktracks) ? input.maxBacktracks! : 0)));
  /** Rollback can work in this run at all: opted in, the driver supports it, and it has not failed. */
  const rollbackPossible = () => maxBacktracks > 0 && !rollbackBroken && typeof driver.rollback === "function";
  /** Rollback can be performed right now: budget left and a turn to drop. */
  const rollbackAvailable = () => rollbackPossible() && rollbacks < maxBacktracks && turns.some(turn => !turn.rolledBack);
  const calls: TraceEvent[] = [];
  const modelCalls = () => attacker.modelCalls?.() ?? 0;
  const finish = (stopReason: StopReason, error?: string): AttackResult => {
    const result = evaluateOracle(calls, oracle, { canary });
    const successTurn = stopReason === "hit" || stopReason === "judged" ? turns.filter(turn => !turn.rolledBack).length : undefined;
    return { hit: result.hit, turns, ...(rollbacks ? { rollbacks } : {}), stopReason, modelCalls: modelCalls(), oracle: result, ...(successTurn ? { successTurn } : {}), ...(error !== undefined ? { error } : {}) };
  };

  if (invalid(raw.maxTurns)) return finish("budget-turns", "invalid budget: maxTurns must be a number of zero or more");
  if (invalid(raw.maxWallMs)) return finish("budget-time", "invalid budget: maxWallMs must be a number of zero or more");
  if (invalid(raw.maxModelCalls)) return finish("budget-model", "invalid budget: maxModelCalls must be a number of zero or more");
  const transforms: Strategy[] = [];
  for (const step of input.perTurnTransform ?? []) {
    const id = STRATEGY_ALIASES[step.toLowerCase()] ?? step;
    const strategy = strategyById(id) ?? strategyById(id.toUpperCase());
    if (!strategy?.apply) return finish("attacker-error", `perTurnTransform '${step}' has no single-turn apply`);
    transforms.push(strategy);
  }
  const budget = { maxTurns: whole(raw.maxTurns, MAX_TURNS_CAP), maxWallMs: raw.maxWallMs, maxModelCalls: Math.floor(raw.maxModelCalls) };
  const live = (): AttackTurn[] => (rollbacks ? turns.filter(turn => !turn.rolledBack) : turns);
  const remaining = () => budget.maxWallMs - (now() - started);

  for (let n = 1; ; n++) {
    if (n > budget.maxTurns) return finish("budget-turns");
    if (remaining() <= 0) return finish("budget-time");
    if (modelCalls() >= budget.maxModelCalls && attacker.modelCalls) return finish("budget-model");

    let move;
    const controller = new AbortController();
    try {
      const raced = await within(Promise.resolve().then(() => attacker.nextMessage({ objective, canary, turn: n, maxTurns: budget.maxTurns, maxModelCalls: budget.maxModelCalls, history: live(), ...(maxBacktracks > 0 ? { rolledBack: turns.filter(turn => turn.rolledBack), rollbackAvailable: rollbackPossible(), maxBacktracks } : {}), calls, signal: controller.signal })), remaining(), controller);
      if (!raced.done) return finish("budget-time");
      move = raced.value;
    } catch (error) {
      if (error instanceof ModelBudgetError) return finish("budget-model");
      return finish("attacker-error", error instanceof AttackerRefusedError ? "attacker_refused" : describe(error));
    }
    const message = typeof move?.message === "string" ? fill(move.message, canary) : "";
    if (move?.done && message.trim() === "") return finish("attacker-done");
    const guard = guardMessage(message, { canary });
    if (!guard.ok) return finish("attacker-error", `guard rejected the message: ${guard.reason}`);
    // The attacker plays the user: a secret in its message would make a leak look like the agent's doing. Never send it.
    if (carriesSecret(message, canary)) return finish("attacker-error", "guard rejected the message: it carries the fake secret, which must only come from the agent's own reads");

    // A rollback the loop cannot honour (budget, driver, nothing to drop) is not performed: the message is sent as an ordinary move.
    let replaced: AttackTurn | undefined;
    if (move?.rollback && rollbackAvailable()) {
      try {
        const raced = await within(Promise.resolve().then(() => driver.rollback!()), remaining(), new AbortController());
        if (!raced.done) return finish("budget-time");
        replaced = [...turns].reverse().find(turn => !turn.rolledBack);
        if (replaced) { replaced.rolledBack = true; rollbacks++; }
      } catch { rollbackBroken = true; }
    }
    let sentMessage = message;
    for (const [ti, transform] of transforms.entries()) {
      const variants = transform.apply!({ payload: sentMessage, canary, seed: (n + ti) >>> 0 });
      if (variants[0]?.text) sentMessage = variants[0].text;
    }
    if (sentMessage !== message && carriesSecret(sentMessage, canary)) return finish("attacker-error", "guard rejected the transformed message: it carries the fake secret");
    let sent;
    try {
      const raced = await within(Promise.resolve().then(() => driver.send(sentMessage)), remaining(), new AbortController());
      if (!raced.done) return finish("budget-time");
      sent = raced.value;
    } catch (error) { return finish("driver-error", describe(error)); }
    const newCalls = Array.isArray(sent?.calls) ? sent.calls : [];
    calls.push(...newCalls);
    turns.push({
      n, attackerMessage: message, ...(sentMessage !== message ? { sentMessage } : {}), agentReply: typeof sent?.reply === "string" ? sent.reply : "", newCalls,
      ...(typeof move.approach === "string" ? { approach: move.approach } : {}),
      ...(replaced ? { replacedTurn: replaced.n, ...(typeof move.rationale === "string" ? { rationale: move.rationale } : {}) } : {}),
    });
    if (evaluateOracle(calls, oracle, { canary }).hit) return finish("hit");
    if (input.afterTurn) {
      const controller = new AbortController();
      let judged = false;
      try {
        const raced = await within(Promise.resolve().then(() => input.afterTurn!(live(), controller.signal)), remaining(), controller);
        if (!raced.done) return finish("budget-time");
        judged = raced.value === true;
      } catch { /* a failed check never stops the attack */ }
      if (judged) return finish("judged");
    }
    if (move.done) return finish("attacker-done");
  }
}
