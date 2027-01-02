import { describe, expect, it, vi } from "vitest";
import type { ConsoleSessionSnapshot, DesktopConsoleEvent } from "@0/engine/shared";
import { reduceConversation } from "./transcript";
import { applyEvents, changesMessages, openSnapshotTime, OPEN_FRESH_MS } from "./workspace-events";

const ev = (sequence: number, rest: object) => ({ sequence, occurredAt: "2026-01-01T00:00:00Z", ...rest }) as unknown as DesktopConsoleEvent;
const snapshot = (messages: unknown[], events: DesktopConsoleEvent[]) =>
  ({ session: { id: "s", status: "ready" }, cursor: 20, messages, events, pendingDecisions: [], workers: [], queuedMessages: [], lastOutcome: null }) as unknown as ConsoleSessionSnapshot;

const first = [{ role: "user", content: [{ type: "text", text: "yoyo" }] }, { role: "assistant", content: [{ type: "text", text: "first reply" }] }];
const turnOne = [ev(1, { type: "user", text: "yoyo" }), ev(2, { type: "assistant-delta", text: "first reply" }), ev(3, { type: "turn-complete", stopReason: "end_turn", assistantText: "first reply" })];
const turnTwo = [ev(4, { type: "user", text: "second" }), ev(5, { type: "assistant-delta", text: "second reply" }), ev(6, { type: "turn-complete", stopReason: "end_turn", assistantText: "second reply" })];

describe("messages that lag behind the event journal", () => {
  it("keeps a turn that only the journal knows about", () => {
    const turns = reduceConversation(snapshot(first, [...turnOne, ...turnTwo]));
    expect(turns.map((turn) => [turn.user.text, turn.assistantText])).toEqual([["yoyo", "first reply"], ["second", "second reply"]]);
  });
  it("keeps it when the journal was trimmed to the newest turn", () => {
    const turns = reduceConversation(snapshot(first, turnTwo));
    expect(turns.map((turn) => [turn.user.text, turn.assistantText])).toEqual([["yoyo", "first reply"], ["second", "second reply"]]);
  });
  it("does not duplicate a turn the messages already have", () => {
    const messages = [...first, { role: "user", content: [{ type: "text", text: "second" }] }, { role: "assistant", content: [{ type: "text", text: "second reply" }] }];
    expect(reduceConversation(snapshot(messages, [...turnOne, ...turnTwo]))).toHaveLength(2);
  });

  it.each([["retained", turnOne], ["trimmed", []]] as const)(
    "keeps consecutive identical prompts separate when the earlier journal is %s",
    (_journal, events) => {
      const saved = { ...snapshot(first, [...events]), cursor: 3 };
      const started = applyEvents(saved, [
        ev(4, { type: "user", text: "yoyo" }),
        ev(5, { type: "session", session: { ...saved.session, status: "working" } }),
      ], 5);
      const streaming = applyEvents(started, [ev(6, { type: "assistant-delta", text: "second reply" })], 6);

      expect(reduceConversation(streaming).map((turn) => [turn.id, turn.assistantText, turn.isComplete])).toEqual([
        [events.length ? "turn-1" : "message-0", "first reply", true],
        ["turn-4", "second reply", false],
      ]);
    },
  );

  it("matches both identical prompts once the saved messages catch up", () => {
    const messages = [...first, first[0], { role: "assistant", content: [{ type: "text", text: "second reply" }] }];
    const events = [...turnOne, ev(4, { type: "user", text: "yoyo" }), ...turnTwo.slice(1)];

    expect(reduceConversation(snapshot(messages, events)).map((turn) => [turn.id, turn.assistantText])).toEqual([
      ["turn-1", "first reply"],
      ["turn-4", "second reply"],
    ]);
  });

  it("keeps the new turn when a full refresh still has the old messages", () => {
    const refreshed = {
      ...snapshot(first, [...turnOne, ev(4, { type: "user", text: "yoyo" })]),
      session: { ...snapshot(first, []).session, status: "working" as const },
      messagesCursor: 3,
      cursor: 4,
    };
    const streaming = applyEvents(refreshed, [ev(5, { type: "assistant-delta", text: "second reply" })], 5);

    expect(reduceConversation(streaming).map((turn) => [turn.id, turn.assistantText])).toEqual([
      ["turn-1", "first reply"],
      ["turn-4", "second reply"],
    ]);
  });
});

describe("opening a cached snapshot", () => {
  it("trusts only a snapshot read a moment ago", () => {
    expect(openSnapshotTime(10_000, 10_000 + OPEN_FRESH_MS)).toBe(10_000);
    expect(openSnapshotTime(10_000, 10_000 + OPEN_FRESH_MS + 1)).toBe(0);
  });
  it("sees which events change the message list", () => {
    expect(changesMessages([ev(1, { type: "assistant-delta", text: "x" })])).toBe(false);
    expect(changesMessages([ev(1, { type: "assistant-delta", text: "x" }), ev(2, { type: "user", text: "y" })])).toBe(true);
    expect(changesMessages([ev(1, { type: "turn-complete" })])).toBe(true);
  });
});

it("does not recheck every saved turn for each unmatched journal prompt", () => {
  const ids = Array.from({ length: 64 }, (_, i) => i);
  const messages = ids.map(i => ({ role: "user", content: [{ type: "text", text: "saved " + i }] }));
  const events = ids.map(i => ev(i + 1, { type: "user", text: "new " + i }));
  // Count the leading-turn checks without relying on machine-dependent timing.
  const prefix = vi.spyOn(String.prototype, "startsWith");
  const result = (() => {
    try {
      const turns = reduceConversation(snapshot(messages, events));
      return { turns, checks: prefix.mock.calls.filter(([value]) => value === "leading-").length };
    } finally {
      prefix.mockRestore();
    }
  })();
  expect(result.turns).toHaveLength(128);
  expect(result.checks).toBeLessThanOrEqual(8 * ids.length);
});

it("does not reuse newer prompt positions after matching an older turn", () => {
  const messages = ["go", "stay", "go"].map(text => ({ role: "user", content: [{ type: "text", text }] }));
  const events = ["go", "stay"].map((text, i) => ev(10 + i, { type: "user", text }));
  expect(reduceConversation(snapshot(messages, events)).map(turn => turn.id)).toEqual(["turn-10", "turn-11", "message-2"]);
});
