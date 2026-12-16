import { expect, it } from "vitest";
import type { ConsoleSessionSnapshot, DesktopConsoleEvent } from "@0/engine/shared";
import { reduceTurns } from "./transcript";

const events = (...items: object[]) => items.map((item, sequence) =>
  ({ sequence, occurredAt: "2026-01-01T00:00:00Z", ...item }) as unknown as DesktopConsoleEvent);
const user = { type: "user", text: "hello" };
const start = (id: string, args: unknown = {}) => ({ type: "tool-start", call: { id, name: "example", arguments: args } });
const result = (id: string) => ({ ...start(id), type: "tool-result", result: id });
const saved = (id: string, input: unknown = {}) => ({ type: "tool_use", id, name: "example", input });
const snapshot = (calls: object[], journal: DesktopConsoleEvent[]) => ({
  session: { status: "ready" }, pendingDecisions: [], events: journal,
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }, { role: "assistant", content: calls }],
}) as unknown as ConsoleSessionSnapshot;

it("routes late results to the latest turn with that ID and keeps duplicate starts grouped", () => {
  const turns = reduceTurns(events(user, start("a"), start("b"), user, result("a"), start("b"), start("b"), result("b")));
  expect(turns.map(turn => turn.toolCalls.map(tool => tool.result))).toEqual([["a", undefined], ["b"]]);
  expect(turns[1].segments).toEqual([{ type: "tools", toolIds: ["b"] }]);
});

it("replaces call history on snapshot and clear", () => {
  const restored = { type: "snapshot", snapshot: snapshot([saved("a")], []) };
  const turns = reduceTurns(events(start("before"), restored, user, result("a"), result("before")));
  expect(turns.map(turn => turn.toolCalls.map(tool => tool.result))).toEqual([["a"], ["before"]]);
  expect(reduceTurns(events(restored, { type: "clear" }, result("a")))[0].toolCalls[0].result).toBe("a");
});

it("keeps one display entry when an ID-less result is replayed after a snapshot", () => {
  const orphan = { type: "tool-result", call: { name: "example" }, result: "done" };
  const restored = { type: "snapshot", snapshot: snapshot([], events(user, orphan)) };
  const turn = reduceTurns(events(restored, orphan))[0];
  expect(turn.segments).toEqual([{ type: "tools", toolIds: ["tool-1"] }]);
});
