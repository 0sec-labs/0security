import { describe, expect, it } from "vitest";
import type { ConsoleSessionSnapshot, DesktopConsoleEvent } from "@0/engine/shared";
import { applyEvents } from "./workspace-events";

const snapshot = { cursor: 1, events: [], messages: [], runtime: { providerId: "openai", model: "mock-fast" }, session: { id: "s" } } as unknown as ConsoleSessionSnapshot;

describe("applyEvents", () => {
  it("adopts the runtime of a session event so a changed model survives a reload", () => {
    const event = { type: "session", sequence: 2, session: { id: "s", runtime: { providerId: "openai", model: "mock-smart" } } } as unknown as DesktopConsoleEvent;
    expect(applyEvents(snapshot, [event], 2).runtime?.model).toBe("mock-smart");
  });
  it("keeps the runtime when the session event carries none", () => {
    const event = { type: "session", sequence: 2, session: { id: "s" } } as unknown as DesktopConsoleEvent;
    expect(applyEvents(snapshot, [event], 2).runtime?.model).toBe("mock-fast");
  });
  it("adopts the folder of a session event so the picker never shows a stale workspace", () => {
    const first = { type: "session", sequence: 2, session: { id: "s", workspacePath: "/a" } } as unknown as DesktopConsoleEvent;
    const back = { type: "session", sequence: 3, session: { id: "s", workspacePath: "/b c" } } as unknown as DesktopConsoleEvent;
    const next = applyEvents(applyEvents(snapshot, [first], 2), [back], 3);
    expect(next.workspacePath).toBe("/b c");
    expect(applyEvents(next, [{ type: "session", sequence: 4, session: { id: "s" } } as unknown as DesktopConsoleEvent], 4).workspacePath).toBe("/b c");
  });
  it("carries a failed folder switch on the session and clears it on the next successful event", () => {
    const error = { path: "/b", message: "Couldn't switch to b. Try again.", at: "t" };
    const failed = applyEvents(snapshot, [{ type: "session", sequence: 2, session: { id: "s", workspacePath: "/a", workspaceError: error } } as unknown as DesktopConsoleEvent], 2);
    expect(failed.session.workspaceError).toEqual(error);
    expect(failed.workspacePath).toBe("/a");
    const ok = applyEvents(failed, [{ type: "session", sequence: 3, session: { id: "s", workspacePath: "/b" } } as unknown as DesktopConsoleEvent], 3);
    expect(ok.session.workspaceError).toBeUndefined();
    expect(ok.workspacePath).toBe("/b");
  });
});

it("reads the original worker list once for a batch of replacements", () => {
  let reads = 0;
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  const workers = ids.map(id => ({ get id() { reads++; return id; } }));
  const updates = ids.map((id, i) => ({ type: "worker", sequence: i + 2, worker: { id } }));
  const next = applyEvents({ ...snapshot, workers } as ConsoleSessionSnapshot, updates as DesktopConsoleEvent[], 65);
  expect(next.workers.map(worker => worker.id)).toEqual(ids);
  expect(reads).toBeLessThanOrEqual(ids.length);
});

it("discards updates before a snapshot and moves the most recently updated worker last", () => {
  const worker = (id: string, turn: number) => ({ id, transcript: [{ turn }] });
  const events = [
    { type: "worker", sequence: 2, worker: worker("a", 1) },
    { type: "snapshot", sequence: 3, snapshot: { ...snapshot, workers: [worker("a", 2)] } },
    { type: "worker", sequence: 4, worker: worker("a", 3), incremental: true },
    { type: "worker", sequence: 5, worker: worker("b", 1) },
    { type: "worker", sequence: 6, worker: worker("a", 4), incremental: true },
  ] as unknown as DesktopConsoleEvent[];
  const next = applyEvents({ ...snapshot, workers: [] }, events, 6);
  expect(next.workers.map(w => [w.id, w.transcript.map(t => t.turn)])).toEqual([["b", [1]], ["a", [2, 3, 4]]]);
});
