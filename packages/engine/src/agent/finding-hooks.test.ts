import { describe, expect, it } from "vitest";
import { FindingHookRegistry, findingPersistence, type FindingHook, type FindingHookInput } from "./finding-hooks.js";
import type { Finding } from "../shared/index.js";
import type { ToolContext } from "./types.js";

function input(overrides: Partial<FindingHookInput> = {}): FindingHookInput {
  return {
    finding: { id: "f1", title: "t", severity: "high" } as Finding,
    args: {},
    persisted: "memory",
    ctx: { findings: [] } as unknown as ToolContext,
    db: null,
    ...overrides,
  };
}

const hook = (id: string, order: number, run: FindingHook["run"], phase: FindingHook["phase"] = "saved"): FindingHook => ({ id, phase, order, run });

describe("FindingHookRegistry", () => {
  it("runs hooks in order, ties by id, regardless of registration order", async () => {
    const seen: string[] = [];
    const r = new FindingHookRegistry();
    r.register(hook("c", 20, () => { seen.push("c"); }));
    r.register(hook("b", 10, () => { seen.push("b"); }));
    r.register(hook("a", 10, () => { seen.push("a"); }));
    await r.run("saved", input());
    expect(seen).toEqual(["a", "b", "c"]);
    expect(r.list("saved")).toEqual(["a", "b", "c"]);
  });

  it("awaits each hook before starting the next", async () => {
    const seen: string[] = [];
    const r = new FindingHookRegistry();
    r.register(hook("slow", 1, async () => { await new Promise((res) => setTimeout(res, 15)); seen.push("slow"); }));
    r.register(hook("fast", 2, () => { seen.push("fast"); }));
    await r.run("saved", input());
    expect(seen).toEqual(["slow", "fast"]);
  });

  it("a throwing hook is reported and does not stop later hooks or change the finding", async () => {
    const errors: string[] = [];
    const r = new FindingHookRegistry((h) => errors.push(h.id));
    const finding = { id: "f1", title: "t", severity: "high" } as Finding;
    const before = JSON.stringify(finding);
    const seen: string[] = [];
    r.register(hook("boom", 1, () => { throw new Error("nope"); }));
    r.register(hook("async-boom", 2, async () => { throw new Error("nope"); }));
    r.register(hook("after", 3, () => { seen.push("after"); }));
    await expect(r.run("saved", input({ finding }))).resolves.toBeUndefined();
    expect(errors).toEqual(["boom", "async-boom"]);
    expect(seen).toEqual(["after"]);
    expect(JSON.stringify(finding)).toBe(before);
  });

  it("survives a throwing error reporter", async () => {
    const r = new FindingHookRegistry(() => { throw new Error("reporter"); });
    const seen: string[] = [];
    r.register(hook("boom", 1, () => { throw new Error("x"); }));
    r.register(hook("after", 2, () => { seen.push("after"); }));
    await r.run("saved", input());
    expect(seen).toEqual(["after"]);
  });

  it("rejects a duplicate id", () => {
    const r = new FindingHookRegistry();
    r.register(hook("a", 1, () => {}));
    expect(() => r.register(hook("a", 2, () => {}, "updated"))).toThrow(/Duplicate finding hook id: a/);
  });

  it("runs only the hooks of the requested phase (updated phase)", async () => {
    const seen: string[] = [];
    const r = new FindingHookRegistry();
    r.register(hook("s", 1, (e) => { seen.push(`saved:${e.phase}`); }));
    r.register(hook("u", 1, (e) => { seen.push(`updated:${e.phase}`); }, "updated"));
    await r.run("updated", input());
    expect(seen).toEqual(["updated:updated"]);
    expect(r.list("updated")).toEqual(["u"]);
  });

  it("amend sets the harness-owned executedPoc field on the live finding", async () => {
    const finding = { id: "f1", title: "t", severity: "high" } as Finding;
    const r = new FindingHookRegistry();
    const record = { outcome: "static-only" } as unknown as NonNullable<Finding["executedPoc"]>;
    r.register(hook("a", 1, (e) => e.amend({ executedPoc: record })));
    await r.run("saved", input({ finding }));
    expect(finding.executedPoc).toBe(record);
  });

  it("derives where a finding is persisted", () => {
    const db = {} as never;
    expect(findingPersistence({ findings: [], persistFindings: false } as unknown as ToolContext, db)).toBe("memory");
    expect(findingPersistence({ findings: [] } as unknown as ToolContext, db)).toBe("db");
    expect(findingPersistence({ findings: [], persistDelegatedFinding: () => ({}) } as unknown as ToolContext, null)).toBe("delegated");
    expect(findingPersistence({ findings: [] } as unknown as ToolContext, null)).toBe("memory");
  });
});
