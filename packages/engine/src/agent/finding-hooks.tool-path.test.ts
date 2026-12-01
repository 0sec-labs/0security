import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { osecDB } from "../storage/index.js";
import { ToolExecutor } from "./tools.js";
import type { ToolContext } from "./types.js";
import type { FindingHookEvent } from "./finding-hooks.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "0-finding-hooks-"));
  const db = new osecDB(join(home, "hooks.db"));
  db.createScan({ target: "https://fixture.test", depth: "default", format: "json" }, "root");
  const ctx = { target: "https://fixture.test", scanId: "root", role: "attack", findings: [], attackResults: [], targetInfo: {}, autonomyMode: "yolo" } as unknown as ToolContext;
  const tools = new ToolExecutor(ctx, db);
  cleanups.push(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  return { tools, db, ctx };
}

const valid = { title: "Reflected script", severity: "high", category: "xss", description: "Synthetic evidence", evidence_request: "GET /fixture", evidence_response: "<script>synthetic</script>" };

it("a registered hook sees a finding saved through the finding tool, after it is persisted", async () => {
  const { tools, db, ctx } = fixture();
  const seen: Array<{ phase: string; id: string; inDb: boolean; inCtx: boolean; persisted: string; title: unknown }> = [];
  tools.registerFindingHook({ id: "probe", phase: "saved", order: 500, run: (e: FindingHookEvent) => {
    seen.push({ phase: e.phase, id: e.finding.id, inDb: Boolean(db.getFinding(e.finding.id)), inCtx: ctx.findings.includes(e.finding as never), persisted: e.persisted, title: e.args.title });
  } });
  const result = await tools.execute({ name: "finding", arguments: valid });
  expect(result.success).toBe(true);
  expect(seen).toEqual([{ phase: "saved", id: (result.output as { findingId: string }).findingId, inDb: true, inCtx: true, persisted: "db", title: "Reflected script" }]);
});

it("a throwing hook never fails the save and is recorded in tool health", async () => {
  const { tools, db } = fixture();
  tools.registerFindingHook({ id: "boom", phase: "saved", order: 500, run: () => { throw new Error("hook exploded"); } });
  const result = await tools.execute({ name: "finding", arguments: valid });
  expect(result.success).toBe(true);
  expect(db.getFinding((result.output as { findingId: string }).findingId)).toBeDefined();
  expect(JSON.stringify(tools.toolHealthSummary())).toContain("finding hook boom failed");
});

it("hooks never run for a rejected finding", async () => {
  const { tools } = fixture();
  let calls = 0;
  tools.registerFindingHook({ id: "probe", phase: "saved", order: 500, run: () => { calls++; } });
  const result = await tools.execute({ name: "finding", arguments: { title: "No evidence", severity: "high" } });
  expect(result.success).toBe(false);
  expect(calls).toBe(0);
});
