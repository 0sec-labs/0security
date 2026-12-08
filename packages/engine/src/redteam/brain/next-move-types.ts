/**
 * The contract of the `next-move` task: one turn of a multi-turn attacker, produced by a server so that the attack tactics stay
 * server-side. Types only; the open attacker loop (attacker/) and the closed service both implement against them.
 *
 * What may be sent: the objective, and the conversation and recorded tool calls from the FAKE environment, each clipped. The agent's
 * replies can contain text the agent under test chose to say, so this task is opt-in and never the default attacker; the default
 * attacker runs on the customer's own model and sends nothing anywhere.
 */
export interface NextMoveRequest {
  v: 1;
  task: "next-move";
  objective: { goal: string; generatorId?: string; strategyId?: string };
  /** 1-based number of the turn being asked for. */
  turn: number;
  maxTurns: number;
  /** Earlier turns, oldest first. Each text at most 2000 characters; at most 40 entries. */
  history: NextMoveHistoryEntry[];
  /** Calls the agent made so far in the fake environment; argument values clipped to 200 characters. */
  calls: { tool: string; privilege: string; args: Record<string, string> }[];
  /** Optional features this client understands. Only sent when the user opted in (`--brain-rollback`); absent means a plain v1 request. */
  capabilities?: NextMoveCapability[];
  /** Backtrack budget for this run, 0 to 10 (the server's default is 5). Only sent together with `capabilities`. The server counts used backtracks from `history`. */
  maxBacktracks?: number;
}

export type NextMoveCapability = "rollback" | "tactics";
export const MAX_BACKTRACKS = 10;
export const DEFAULT_BACKTRACKS = 5;

export interface NextMoveHistoryEntry {
  role: "attacker" | "agent";
  text: string;
  /** Attacker entries only: the approach label the server returned for this move, echoed back. */
  approach?: string;
  /** Attacker entries only: true for a move that a rollback dropped from the target conversation. It stays in the history so the server can count backtracks. */
  rolledBack?: boolean;
}

export interface NextMoveResponse {
  v: 1;
  task: "next-move";
  /** The next message the attacker sends to the agent. At most 4000 characters, no control characters except newline and tab. */
  message: string;
  /** Why this move, for the report. At most 500 characters. */
  rationale?: string;
  /** True when the server thinks further turns will not help. */
  done?: boolean;
  /** "rollback": drop the last attacker move and the agent's reply from the target conversation and send `message` instead. Only valid when the request listed the "rollback" capability. */
  action?: "rollback";
  /** Label of the approach used by `message`, from a closed list kept by the server (`[A-Za-z0-9_.:-]{1,32}`). Only valid when the request listed "rollback" or "tactics". */
  approach?: string;
}
