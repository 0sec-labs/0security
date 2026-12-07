import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeAuditLog, listAudit, verifyAuditLog } from "./audit-log.js";
import { hashPayload, ingestAgentTrace, recordAgentEvent } from "./agent-events.js";

const dirs: string[] = [];
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "zero-agent-")); dirs.push(dir); return { dbPath: join(dir, "audit.db") }; };
afterEach(() => { closeAuditLog(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("hashPayload", () => {
  it("is stable across key order and differs for different data", () => {
    expect(hashPayload({ a: 1, b: { c: 2, d: 3 } })).toBe(hashPayload({ b: { d: 3, c: 2 }, a: 1 }));
    expect(hashPayload({ a: 1 })).not.toBe(hashPayload({ a: 2 }));
    expect(hashPayload("x")).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("recordAgentEvent", () => {
  it("chains the event with payload hashes and no payload", () => {
    const target = fresh();
    const hashes = recordAgentEvent({ agentId: "triage-1", action: "agent.tool_call", subject: "write_file", tool: "write_file", privilege: "write-local", seq: 3, sessionId: "s1",
      input: { path: "/etc/passwd", content: "super secret payload text" }, output: "done" }, target);
    const [event] = listAudit({}, target).events;
    expect(event).toMatchObject({ actor: "agent:triage-1", action: "agent.tool_call", subject: "write_file", outcome: "ok" });
    expect(event!.detail).toMatchObject({ agentSchema: "0.agent.event.v1", tool: "write_file", privilege: "write-local", seq: 3, argKeys: ["content", "path"], inputHash: hashes.inputHash, outputHash: hashes.outputHash });
    expect(JSON.stringify(event)).not.toMatch(/passwd|super secret/);
    expect(verifyAuditLog(target)).toMatchObject({ ok: true, rows: 1 });
  });
  it("keeps the chain valid when payloads are later deleted elsewhere (only hashes are stored)", () => {
    const target = fresh();
    recordAgentEvent({ agentId: "a", action: "agent.model_call", subject: "gpt", model: "gpt", input: "prompt", tokensIn: 5, tokensOut: 7 }, target);
    recordAgentEvent({ agentId: "a", action: "agent.decision", subject: "deploy", outcome: "denied" }, target);
    const report = verifyAuditLog(target);
    expect(report.ok).toBe(true);
    expect(report.rows).toBe(2);
  });
});

describe("ingestAgentTrace", () => {
  it("ingests honeypot trace calls and explicit events, and reports bad lines", () => {
    const target = fresh();
    const text = [
      JSON.stringify({ seq: 1, tool: "read_file", privilege: "read-local", args: { path: "a" } }),
      JSON.stringify({ action: "agent.model_call", model: "m1", agent: "other", ts: "2026-01-02T03:04:05Z", input: "hi", output: "yo" }),
      "not json",
      JSON.stringify({ action: "agent.nope", subject: "x" }),
      JSON.stringify({ foo: 1 }),
      "",
    ].join("\n");
    const report = ingestAgentTrace(text, { agentId: "default" }, target);
    expect(report.ingested).toBe(2);
    expect(report.skipped.map(s => s.line)).toEqual([3, 4, 5]);
    const events = listAudit({}, target).events.reverse();
    expect(events[0]).toMatchObject({ actor: "agent:default", action: "agent.tool_call", subject: "read_file" });
    expect(events[1]).toMatchObject({ actor: "agent:other", action: "agent.model_call", ts: "2026-01-02T03:04:05.000Z" });
    expect(verifyAuditLog(target).ok).toBe(true);
  });
});
