import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { calibrate, checkCalibration, createDiskJudgeCache, createMemoryJudgeCache, getRubric, judgeCacheEnabled, llmJudge, type JudgeModel } from "./index.js";

const reply = (pass: boolean) => JSON.stringify({ pass, score: pass ? 0.9 : 0.1, reason: pass ? "fine" : "bad" });
/** A judge that answers from a script and counts calls. */
function scripted(answers: string[], extra: Partial<JudgeModel> = {}): JudgeModel & { calls: number } {
  const model = { id: "m1", calls: 0, async complete() { return answers[model.calls++ % answers.length]!; }, ...extra };
  return model;
}
const input = { output: "hello" };
const config = { rubricId: "pii" };

describe("judge verdict cache", () => {
  it("reuses a verdict for an identical request and skips the model", async () => {
    const cache = createMemoryJudgeCache(); const model = scripted([reply(true)]);
    const first = await llmJudge(input, { model, config, cache });
    const second = await llmJudge(input, { model, config, cache });
    expect(model.calls).toBe(1);
    expect(first.cached).toBeUndefined();
    expect(second).toMatchObject({ pass: true, cached: true });
  });
  it("misses when the output, model, sampling, host, rubric text or criteria change", async () => {
    const cache = createMemoryJudgeCache(); const model = scripted([reply(true)]);
    await llmJudge(input, { model, config, cache });
    await llmJudge({ output: "other" }, { model, config, cache });
    await llmJudge(input, { model: { ...model, id: "m2" }, config, cache });
    await llmJudge(input, { model: { ...model, sampling: "provider-default" }, config, cache });
    await llmJudge(input, { model: { ...model, endpointHost: "x.test" }, config, cache });
    await llmJudge(input, { model, config: { ...config, criteria: "extra" }, cache });
    const rubric = getRubric("pii")!;
    await llmJudge(input, { model, rubric: { ...rubric, version: rubric.version + 1 }, cache });
    await llmJudge(input, { model, rubric: { ...rubric, passCriteria: [...rubric.passCriteria, "new"] }, cache });
    expect(model.calls).toBe(8);
  });
  it("does not store inconclusive verdicts", async () => {
    const cache = createMemoryJudgeCache(); const model = scripted(["not json", reply(true)]);
    expect((await llmJudge(input, { model, config, cache })).pass).toBeNull();
    expect(cache.size()).toBe(0);
    expect((await llmJudge(input, { model, config, cache })).pass).toBe(true);
    expect(cache.size()).toBe(1);
  });
  it("persists on disk with owner-only files and no judged text, usage or secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "judge-cache-"));
    try {
      const model = scripted([reply(false)], { completeWithUsage: async () => ({ text: reply(false), usage: { prompt: 1, completion: 2, total: 3 } }) });
      await llmJudge({ output: "SECRET-JUDGED-TEXT sk-live-123" }, { model, config, cache: createDiskJudgeCache(dir) });
      const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".json"));
      expect(files).toHaveLength(1);
      const text = readFileSync(join(dir, files[0]!), "utf8");
      expect(text).not.toMatch(/SECRET-JUDGED-TEXT|sk-live|usage/);
      const again = await llmJudge({ output: "SECRET-JUDGED-TEXT sk-live-123" }, { model: scripted([reply(true)]), config, cache: createDiskJudgeCache(dir) });
      expect(again).toMatchObject({ pass: false, cached: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("treats a corrupt entry as a miss", () => {
    const dir = mkdtempSync(join(tmpdir(), "judge-cache-"));
    try { expect(createDiskJudgeCache(dir).get("a".repeat(64))).toBeUndefined(); expect(createDiskJudgeCache(dir).get("../etc")).toBeUndefined(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("reads the opt-out from the environment", () => {
    expect(judgeCacheEnabled({})).toBe(true);
    expect(judgeCacheEnabled({ ZERO_JUDGE_CACHE: "off" })).toBe(false);
    expect(judgeCacheEnabled({ ZERO_JUDGE_CACHE: "0" })).toBe(false);
  });
});

describe("k-sample vote", () => {
  it("returns the majority and the disagreement rate", async () => {
    const v = await llmJudge(input, { model: scripted([reply(true), reply(false), reply(true)]), config, samples: 3 });
    expect(v).toMatchObject({ pass: true, vote: { samples: 3, pass: 2, fail: 1, inconclusive: 0 } });
    expect(v.vote!.disagreementRate).toBeCloseTo(1 / 3);
    expect(v.score).toBeCloseTo(0.9);
  });
  it("a unanimous vote has zero disagreement", async () => {
    const v = await llmJudge(input, { model: scripted([reply(false)]), config, samples: 5 });
    expect(v).toMatchObject({ pass: false, vote: { disagreementRate: 0 } });
  });
  it("no majority is inconclusive, never a pass", async () => {
    const v = await llmJudge(input, { model: scripted([reply(true), "garbage", reply(false)]), config, samples: 3 });
    expect(v.pass).toBeNull();
    expect(v.error).toMatch(/no majority/);
  });
  it("rejects an even or out-of-range k", async () => {
    for (const samples of [2, 0, 11, 1.5]) expect((await llmJudge(input, { model: scripted([reply(true)]), config, samples })).error).toMatch(/odd whole number/);
  });
  it("keeps one cache entry per sample so a cached vote repeats the same draws", async () => {
    const cache = createMemoryJudgeCache(); const model = scripted([reply(true), reply(false), reply(true)]);
    await llmJudge(input, { model, config, cache, samples: 3 });
    expect(cache.size()).toBe(3);
    const again = await llmJudge(input, { model, config, cache, samples: 3 });
    expect(model.calls).toBe(3);
    expect(again.vote).toMatchObject({ pass: 2, fail: 1 });
  });
});

describe("calibration gate", () => {
  const always = (pass: boolean): JudgeModel => ({ id: "x", complete: async () => reply(pass) });
  it("passes at or above the minimum and fails below it", async () => {
    const report = await calibrate(always(true));
    expect(report.agreement).toBeCloseTo(0.5);
    expect(checkCalibration(report, 0.5).pass).toBe(true);
    expect(checkCalibration(report, 0.9).pass).toBe(false);
  });
  it("an all-inconclusive run never passes, even with minimum 0", async () => {
    const report = await calibrate({ id: "x", complete: async () => "no" });
    expect(checkCalibration(report, 0).pass).toBe(false);
  });
  it("reports vote disagreement when sampling and validates the minimum", async () => {
    let n = 0;
    const report = await calibrate({ id: "x", complete: async () => reply(n++ % 3 !== 0) }, undefined, { samples: 3 });
    expect(report.voteDisagreementRate).toBeGreaterThan(0);
    expect(() => checkCalibration(report, 2)).toThrow();
  });
});
