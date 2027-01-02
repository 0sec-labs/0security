import { expect, it } from "vitest";
import type { DesktopConsoleEvent } from "@0/engine/shared";
import { reduceTurns } from "./transcript";

const replay = (...events: object[]) => reduceTurns(events as DesktopConsoleEvent[]);
const request = (id: string) => ({ type: "decision", decision: { id } });
const resolve = (id: string) => ({ type: "decision-resolved", decisionId: id, approved: true });

it("bounds decision ID reads during replay", () => {
  let reads = 0;
  const events = Array.from({ length: 64 }, (_, i) => [
    { type: "decision", decision: { get id() { reads++; return String(i); } } },
    { type: "decision-resolved", get decisionId() { reads++; return String(i); }, approved: true },
  ]).flat();
  const [turn] = replay(...events);
  expect(turn.decisions).toHaveLength(64);
  expect(turn.decisions.every(item => item.approved)).toBe(true);
  expect(reads).toBeLessThanOrEqual(64 * 4);
});

it("resolves the latest occurrence and preserves late results for older turns", () => {
  const turns = replay(request("a"), request("b"), { type: "user", sequence: 3, text: "next" },
    request("a"), request("a"), resolve("a"), resolve("b"));
  expect(turns.map(turn => turn.decisions.map(item => item.approved))).toEqual([[undefined, true], [true]]);
});

it("rebuilds decision references after a snapshot and resets them on clear", () => {
  const snapshot = { type: "snapshot", snapshot: { session: { status: "waiting" }, messages: [], events: [request("a")], pendingDecisions: [] } };
  expect(replay(snapshot, resolve("a"))[0].decisions[0].approved).toBe(true);
  expect(replay(snapshot, { type: "clear" }, request("a"))[0].decisions[0].resolved).toBe(false);
});
