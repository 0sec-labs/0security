import { expect, it } from "vitest";
import type { ConsoleSessionSnapshot, DesktopConsoleEvent } from "@0/engine/shared";
import { reduceConversation } from "./transcript";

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

it("serializes each call at most once when saved and live arguments differ", () => {
  let reads = 0;
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  const args = (value: string) => ({ toJSON() { reads++; return value; } });
  const turn = reduceConversation(snapshot(ids.map(id => saved(id, args(id))),
    events(user, ...ids.map(id => start("live" + id, args("live" + id))))))[0];
  expect(turn.toolCalls).toHaveLength(128);
  expect(reads).toBeLessThanOrEqual(128);
});

it("reserves exact IDs and pairs repeated calls newest first", () => {
  const turn = reduceConversation(snapshot(["old", "middle", "new", "exact"].map(id => saved(id)),
    events(user, result("exact"), result("first"), result("last"))))[0];
  expect(turn.toolCalls.map(tool => tool.result)).toEqual([undefined, "first", "last", "exact"]);
});
