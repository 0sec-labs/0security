import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ScriptWorker } from "./worker.js";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = { end: () => undefined, destroy: () => undefined };
  kill(): boolean { return true; }
}

describe("ScriptWorker close()", () => {
  it("deduplicates concurrent close() calls until child exits", async () => {
    const worker = new ScriptWorker({ runtime: "node", file: "noop.js", function: "fn", cwd: "." });
    const child = new FakeChild();
    (worker as unknown as { child: FakeChild }).child = child;

    let firstDone = false;
    let secondDone = false;
    const p1 = worker.close().then(() => { firstDone = true; });
    const p2 = worker.close().then(() => { secondDone = true; });
    await Promise.resolve();
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    child.emit("exit", 0, null);
    await Promise.all([p1, p2]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
  });

  it("resolves close() when child emits error without exit", async () => {
    const worker = new ScriptWorker({ runtime: "node", file: "noop.js", function: "fn", cwd: "." });
    const child = new FakeChild();
    (worker as unknown as { child: FakeChild }).child = child;

    const closing = worker.close();
    child.emit("error", new Error("ENOENT"));
    await closing;
  });
});
