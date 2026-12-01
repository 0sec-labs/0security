import { eventBus } from "../../events/bus.js";
import { diag } from "../../diagnostics/channel.js";
import { reduceCoordinatorState, superviseCoordinator, type CoordinatorState, type CoordinatorIntervention } from "../coordinator-rails.js";
import { sendOperatorMessage, type MessagingRuntime } from "../agent-messaging.js";
import type { NativeAgentConfig, NativeAgentLoopOptions, NativeAgentState } from "./types.js";

/** The loop values the coordinator supervisor reads; the supervisor never writes them. */
export interface CoordinatorSupervisionHost {
  config: NativeAgentConfig;
  state: NativeAgentState;
  onEvent: NativeAgentLoopOptions["onEvent"];
  coordinatorRailsEnabled: boolean;
}

export function createCoordinatorSupervision(host: CoordinatorSupervisionHost) {
  const { config, state, onEvent, coordinatorRailsEnabled } = host;

  // ── Coordinator rails (multi-agent supervisor) ──
  // Additive, feature-flagged (ZERO_FEATURE_COORDINATOR_RAILS, default OFF /
  // opt-IN). Set the env var to "1"/"true" to enable. Default off so the
  // supervisor's nudge/intervention events never surface as transcript noise
  // unless the operator opts in. When on, this loop's
  // spawned sub-agents (spawn_agent/spawn_agents) are observed via the eventBus
  // and the pure rails in `coordinator-rails.ts` (stall watchdog on
  // idle-since-last-output, kill-vs-escalate policy, anti-solo-takeover gate,
  // and loop/repetition detection) run BETWEEN iterations. The supervisor NEVER
  // touches `toolCtx.findings` (a reaped/stalled child's saved findings are
  // preserved) and LOGS every intervention AND enforcement action through the
  // diagnostics channel + `onEvent` — never raw stdout. Its enforcement is
  // conservative and non-destructive: a spin / warn-or-escalate stall is
  // NUDGED (a guidance message to the affected running child via
  // `sendOperatorMessage` when a messaging runtime is wired, otherwise an
  // `onEvent` the surface can show); an anti-takeover trip surfaces a
  // checkpoint/yield signal; and a provably-dead 'kill' is DOWNGRADED to
  // escalate-to-operator because no per-agent cancellation path is wired to a
  // spawned subagent (see `actOnIntervention`). When the flag is opted out
  // nothing subscribes and the supervise step is skipped, so behavior is
  // byte-identical to the legacy path.
  let coordinatorState: CoordinatorState = {};
  // Log each (agent, kind, action) transition once so a persistent condition
  // does not spam the diagnostics channel every turn.
  const loggedInterventions = new Set<string>();
  const unsubscribeCoordinator = coordinatorRailsEnabled
    ? eventBus.subscribe({
        emit: (type, payload) => {
          if (type === "subagent_lifecycle" || type === "subagent_progress") {
            coordinatorState = reduceCoordinatorState(
              coordinatorState,
              { type, payload },
              Date.now(),
            );
          }
        },
      })
    : () => {};

  function runCoordinatorSupervisor(): void {
    if (!coordinatorRailsEnabled) return;
    let interventions: CoordinatorIntervention[];
    try {
      // Bind the takeover gate to this loop's own turn budget so a single
      // child can never eat the whole allocation.
      interventions = superviseCoordinator(coordinatorState, {
        now: Date.now(),
        totalBudget: config.maxTurns,
      });
    } catch {
      // The supervisor is best-effort telemetry — it must never break the loop.
      return;
    }
    for (const iv of interventions) {
      const key = `${iv.agentId}:${iv.kind}:${iv.action}`;
      if (loggedInterventions.has(key)) continue;
      loggedInterventions.add(key);
      diag.warn("coordinator_rails_intervention", iv.reason, {
        scanId: config.scanId,
        agentId: iv.agentId,
        kind: iv.kind,
        action: iv.action,
        turn: state.turnCount,
        ...(iv.idleMs !== undefined ? { idleMs: iv.idleMs } : {}),
        ...(iv.share !== undefined ? { share: iv.share } : {}),
        ...(iv.repeatCount !== undefined ? { repeatCount: iv.repeatCount } : {}),
      });
      onEvent?.("coordinator_intervention", {
        turn: state.turnCount,
        agentId: iv.agentId,
        kind: iv.kind,
        action: iv.action,
        reason: iv.reason,
      });
      // ── Enforcement: ACT on the intervention (conservative, non-destructive,
      // never touches findings). Wrapped so an action can never break the loop.
      try {
        actOnIntervention(iv);
      } catch {
        /* enforcement is best-effort — it must never break the loop */
      }
    }
  }

  // Narrow the loop's (deliberately untyped) `agentMessaging` handle to a
  // MessagingRuntime we can address a running child through. Returns undefined
  // when messaging is not wired for this session, in which case a nudge falls
  // back to a surfaced `onEvent`.
  function nudgeMessagingRuntime(): MessagingRuntime | undefined {
    const m = config.agentMessaging as Partial<MessagingRuntime> | undefined;
    if (
      m &&
      typeof m === "object" &&
      typeof m.selfId === "string" &&
      typeof m.selfRole === "string" &&
      typeof m.projectPath === "string"
    ) {
      return m as MessagingRuntime;
    }
    return undefined;
  }

  // Log (once, via diagnostics — never stdout) AND surface the concrete
  // ENFORCEMENT action the supervisor took for an intervention. Dedup is the
  // caller's `loggedInterventions` key, so this fires at most once per
  // (agent, kind, action). Never touches `toolCtx.findings`.
  function emitCoordinatorAction(
    iv: CoordinatorIntervention,
    enforcement: string,
    detail: string,
  ): void {
    diag.warn("coordinator_rails_action", detail, {
      scanId: config.scanId,
      agentId: iv.agentId,
      kind: iv.kind,
      intervention: iv.action,
      enforcement,
      turn: state.turnCount,
    });
    onEvent?.("coordinator_action", {
      turn: state.turnCount,
      agentId: iv.agentId,
      kind: iv.kind,
      intervention: iv.action,
      enforcement,
      reason: detail,
    });
  }

  // Map one supervisor intervention to a concrete, conservative enforcement:
  //   • loop-detection nudge/force-pivot, or stall warn/escalate → NUDGE the
  //     affected running child (guidance message via `sendOperatorMessage` when
  //     a messaging runtime is wired; else a surfaced `onEvent`).
  //   • anti-takeover checkpoint → surface a checkpoint/yield signal (NO kill).
  //   • kill-escalate 'kill' (provably dead) → DOWNGRADED to escalate-to-operator
  //     because this intervention is not wired to the worker cancellation tree.
  //     Cooperative cancellation alone cannot prove in-process work has stopped. Other
  //     kill-escalate actions (escalate-to-operator / restart) surface as an
  //     operator escalation. Findings are never touched by any branch.
  function actOnIntervention(iv: CoordinatorIntervention): void {
    const isNudge =
      (iv.kind === "loop-detection" &&
        (iv.action === "nudge" || iv.action === "force-pivot")) ||
      (iv.kind === "stall-watchdog" &&
        (iv.action === "warn" || iv.action === "escalate"));

    if (isNudge) {
      const body =
        `[coordinator] ${iv.reason}. Change approach: try a different tool, ` +
        `endpoint, parameter, or technique instead of repeating the last action.`;
      const runtime = nudgeMessagingRuntime();
      if (runtime) {
        try {
          const res = sendOperatorMessage(runtime, iv.agentId, body, Date.now());
          if (res.ok) {
            emitCoordinatorAction(
              iv,
              "nudge-message",
              `nudged agent ${iv.agentId} via operator message`,
            );
            return;
          }
        } catch {
          /* delivery failed — fall back to the event surface below */
        }
      }
      emitCoordinatorAction(
        iv,
        "nudge-event",
        `nudge surfaced via event for ${iv.agentId} (no messaging runtime wired)`,
      );
      return;
    }

    if (iv.kind === "anti-takeover" && iv.action === "checkpoint") {
      emitCoordinatorAction(
        iv,
        "checkpoint",
        `checkpoint/yield signal surfaced for ${iv.agentId} (no hard-kill)`,
      );
      return;
    }

    if (iv.kind === "kill-escalate") {
      if (iv.action === "kill") {
        emitCoordinatorAction(
          iv,
          "escalate-downgraded-from-kill",
          `provably-dead ${iv.agentId}: no per-agent cancellation path wired — ` +
            `escalating to operator instead of killing (in-flight work preserved)`,
        );
      } else {
        // escalate-to-operator / restart both surface as an operator escalation:
        // there is no restart-capable dispatch here either, so we hand off.
        emitCoordinatorAction(iv, "escalate-to-operator", iv.reason);
      }
      return;
    }
  }

  return { runCoordinatorSupervisor, unsubscribeCoordinator };
}
