import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { automaticWindow, estimateAutomatic, readAutomaticLedger, reserveAutomatic } from "./automatic.js";
import { decodeOtlpJson } from "./decode.js";
import { scoreTraces } from "./score-run.js";
import type { TraceScoreSpec } from "./score.js";

const spans = decodeOtlpJson(JSON.parse(readFileSync(new URL("../../../../../examples/production-traces/traces.otlp.json", import.meta.url), "utf8")));
const rule = { id: "support", version: "v1", sampleRate: 1, retries: 1, weeklyMaxJudgeCalls: 2, weeklyMaxTraces: 2 };
const spec: TraceScoreSpec = { assert: [{ type: "llm-rubric", value: "Helpful" }] };
const base = { mode: "file" as const, from: "export", toolVersion: "test", configHash: "hash", configPath: "test.yaml", startedAt: "2026-12-17T00:00:00Z", now: () => new Date("2026-12-17T00:00:01Z") };

describe("automatic trace scoring", () => {
  it("projects eligible volume before sampling, separately from the weekly limit", () => {
    expect(estimateAutomatic(spans, { ...spec, filter: { services: ["support-bot"] } }, { ...rule, sampleRate: 0.5 }, 60))
      .toMatchObject({ matched: 2, weeklyEligible: 336, weeklySampled: 168, weeklyTraces: 2, maxAttemptsAtEstimate: 4 });
  });
  it("reserves calls, blocks duplicate delivery after a restart, and retries inconclusive checks only on redelivery", async () => {
    const state = readAutomaticLedger();
    const first = reserveAutomatic(spans, spec, rule, state);
    expect(first.overBudget).toBe(1);
    expect(state.judgeCalls).toBe(2);
    expect(reserveAutomatic(spans, spec, rule, readAutomaticLedger(JSON.stringify(state))).spans).toEqual([]);
    const { results } = await scoreTraces({ ...base, spans: first.spans, spec: first.spec });
    expect(results.exitCode).toBe(2);
    first.finish(results);
    expect(state.judgeCalls).toBe(0);
    const retry = reserveAutomatic(spans, spec, rule, state);
    expect(retry.spans).toEqual(first.spans);
    retry.finish(results);
    expect(reserveAutomatic(spans, spec, rule, state).duplicates).toBe(2);
    expect(JSON.stringify(state)).not.toContain(first.spans[0]!.traceId);
  });
  it("keeps an exhausted judge budget at zero and never retries a definitive result", async () => {
    const state = readAutomaticLedger();
    state.judgeCalls = 2;
    const plan = reserveAutomatic(spans, { assert: [{ type: "contains", value: "reset" }] }, rule, state);
    expect(plan.spec.maxJudgeCalls).toBe(0);
    const { results } = await scoreTraces({ ...base, spans: plan.spans, spec: plan.spec });
    plan.finish(results);
    expect(reserveAutomatic(spans, spec, rule, state).spans).toEqual([]);
    expect(state.judgeCalls).toBe(2);
  });
  it("isolates rule versions and resets at Monday UTC, fails closed on invalid state", () => {
    const now = new Date("2026-12-20T23:59:59Z");
    expect(automaticWindow(rule, now)).toBe(automaticWindow(rule, base.now()));
    expect(automaticWindow(rule, now)).not.toBe(automaticWindow({ ...rule, version: "v2" }, now));
    expect(automaticWindow(rule, now)).not.toBe(automaticWindow(rule, new Date("2026-12-21T00:00:00Z")));
    expect(() => readAutomaticLedger('{"judgeCalls":-1,"attempts":{}}')).toThrow();
  });
});
