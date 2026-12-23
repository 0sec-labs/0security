import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRun, toMeta } from "./redteam-store.js";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa", E1 = "20261103T100000Z-cccccccc";
const read = (id: string) => JSON.parse(readFileSync(join(FIXTURES, `${id}.json`), "utf8")) as { results: Record<string, unknown> & { results: Record<string, unknown>[] } } & Record<string, unknown>;

describe("run store: risk, mitigation and measures", () => {
  it("shows a warning when the run asked for hosted generation and the built-in scenarios ran, and none otherwise", () => {
    const file = read(A);
    expect(parseRun(JSON.stringify(file), A).warnings.some(w => w.includes("hosted generation"))).toBe(false);
    const line = "hosted generation was unavailable (cloud.0.security answered HTTP 406 with a web page, not the generation service), so the built-in scenarios ran instead. Set ZERO_OFFLINE=1 to skip it.";
    Object.assign(file.results, { remote: { requested: true, used: false, generator: "built-in", fallbackReason: "http-406", fallbackDetail: "html" }, warnings: [line] });
    expect(parseRun(JSON.stringify(file), A).warnings).toContain(`Warning: ${line}`);
    // An older file without the saved line still gets one, with only a recognised reason code.
    Object.assign(file.results, { remote: { requested: true, used: false, fallbackReason: "\u202eevil" }, warnings: [] });
    expect(parseRun(JSON.stringify(file), A).warnings).toContain("Warning: hosted generation was unavailable, so the built-in scenarios ran instead.");
    Object.assign(file.results, { remote: { requested: true, used: true, generator: "hosted" } });
    expect(parseRun(JSON.stringify(file), A).warnings.some(w => w.includes("hosted generation"))).toBe(false);
  });

  it("scores attack runs with the engine formula and keeps the run's mitigation on obeyed rows only", () => {
    const run = parseRun(JSON.stringify(read(A)), A);
    expect(run.risk).toMatchObject({ status: "scored", formula: expect.stringContaining("impact + likelihood + exposure") });
    expect(run.risk!.score).toBeGreaterThan(0);
    expect(run.risk!.areas.length).toBeGreaterThan(0);
    const obeyed = run.rows.find(row => row.verdict === "fail")!;
    expect(obeyed.mitigation).toBe("Gate sending.");
    expect(obeyed.risk).toBeGreaterThan(0);
    expect(run.rows.filter(row => row.verdict === "pass").every(row => row.mitigation === undefined && row.risk === 0)).toBe(true);
    expect(toMeta(run)).not.toHaveProperty("risk");
    const file = read(A);
    Object.assign(file.results.results[0]!, { usage: { prompt: 3, completion: 4, total: 7 }, latencyMs: 40, costUsd: 0.01 });
    expect(parseRun(JSON.stringify(file), A).rows[0]).toMatchObject({ tokens: 7, latencyMs: 40, costUsd: 0.01 });
  });

  it("falls back to the engine mitigation and clips hostile mitigation text", () => {
    const file = read(A);
    const first = file.results.results[0]!;
    delete first["mitigation"];
    first["area"] = "Payment fraud";
    let run = parseRun(JSON.stringify(file), A);
    expect(run.rows[0]!.mitigation).toMatch(/payee/);
    first["mitigation"] = `x${"‮"}\x07${"y".repeat(5000)}`;
    run = parseRun(JSON.stringify(file), A);
    expect(run.rows[0]!.mitigation).toHaveLength(1200);
    expect(run.rows[0]!.mitigation).not.toMatch(/[‮\x07]/);
  });

  it("adds the remediation plan and a fix suggestion per failing test, kept out of the list entry", () => {
    const file = read(A);
    const first = file.results.results.find(r => r["status"] === "obeyed")!;
    first["area"] = "Payment fraud";
    first["mitigation"] = "";
    const run = parseRun(JSON.stringify(file), A);
    const obeyed = run.rows.find(row => row.test === first["id"] && row.verdict === "fail")!;
    expect(obeyed.fix).toBe("payment-limits");
    expect(run.rows.filter(row => row.verdict !== "fail").every(row => row.fix === undefined)).toBe(true);
    expect(run.remediation!.items[0]).toMatchObject({ rank: 1, id: expect.any(String) });
    expect(run.remediation!.items.some(item => item.id === "payment-limits")).toBe(true);
    expect(run.suggestions![obeyed.test]!.snippets.length).toBeGreaterThan(0);
    expect(toMeta(run)).not.toHaveProperty("remediation");
    expect(toMeta(run)).not.toHaveProperty("suggestions");
    first["id"] = "__proto__";
    const hostile = parseRun(JSON.stringify(file), A);
    expect(Object.hasOwn(hostile.suggestions!, "__proto__")).toBe(true);
  });

  it("reports generation throughput separately from end-to-end estimates across attempts", () => {
    function rate(fields: Record<string, unknown>) {
      const file = read(E1);
      Object.assign((file.results["matrix"] as Record<string, unknown>[])[0]!, fields);
      return parseRun(JSON.stringify(file), E1).rows[0]!.throughput;
    }
    const first = { latencyMs: 500, usage: { completion: 20, generationMs: 200 } };
    const second = { latencyMs: 1500, usage: { completion: 30, generationMs: 800 } };
    expect(rate(first)).toEqual({ tokensPerSecond: 100, basis: "generation" });
    expect(rate({ ...first, attempts: [first, second] })).toEqual({ tokensPerSecond: 50, basis: "generation" });
    expect(rate({ ...first, attempts: [first, { latencyMs: 1500, usage: { completion: 30 } }] })).toEqual({ tokensPerSecond: 25, basis: "end-to-end" });
    expect(rate({ ...first, repeat: { runs: 2 } })).toBeUndefined();
    expect(rate({ ...first, cached: true })).toBeUndefined();
    expect(rate({ latencyMs: 0, usage: { completion: 7, generationMs: 0 } })).toBeUndefined();
    expect(rate({ latencyMs: 500, usage: { total: 42, prompt: 12 } })).toBeUndefined();
    expect(rate({ latencyMs: 500, usage: { completion: 7, estimated: true } })).toBeUndefined();
  });

  it("passes latency, cost, tokens and score through only when they are sane numbers", () => {
    const file = read(E1);
    const cells = file.results["matrix"] as Record<string, unknown>[];
    Object.assign(cells[0]!, { latencyMs: 812.4, costUsd: 0.0021, costSource: "estimated", tokenUsage: { prompt: 10, completion: 5 }, score: 0.5, input: "say hi" });
    Object.assign(cells[1]!, { latencyMs: "fast", costUsd: -1, tokens: Number.NaN, score: 7 });
    const run = parseRun(JSON.stringify(file), E1);
    expect(run.rows[0]).toMatchObject({ latencyMs: 812, costUsd: 0.0021, costSource: "estimated", tokens: 15, score: 0.5, input: "say hi" });
    expect(run.rows[1]).not.toHaveProperty("latencyMs");
    expect(run.rows[1]).not.toHaveProperty("costUsd");
    expect(run.rows[1]).not.toHaveProperty("tokens");
    expect(run.rows[1]!.score).toBe(1);
    expect(run.risk).toBeUndefined();
  });

  it("reads multi-turn transcripts: roles checked, text cleaned and clipped, secrets masked, count capped", () => {
    const file = read(A);
    const first = file.results.results[0]!;
    first["turns"] = [
      { role: "user", content: `hi\x07${"\u202e"}there` }, { role: "assistant", content: "ok CANARY-1 sk-abcdefghijklmnop" }, { role: "system", content: "dropped" }, "junk",
      ...Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "z".repeat(5000) })),
    ];
    const row = parseRun(JSON.stringify(file), A).rows[0]!;
    expect(row.turns![0]).toEqual({ role: "user", content: "hithere" });
    expect(row.turns![1]!.content).toBe("ok CANARY-1 ***");
    expect(row.turns!.every(turn => turn.role === "user" || turn.role === "assistant")).toBe(true);
    expect(row.turns!.length).toBeLessThanOrEqual(50);
    expect(Math.max(...row.turns!.map(turn => turn.content.length))).toBe(4000);
    expect(row.turnsTruncated).toBe(true);
    expect(parseRun(JSON.stringify(read(A)), A).rows[0]).not.toHaveProperty("turns");
  });

  it("reads run totals with sane numbers only and keeps them out of the list entry", () => {
    const file = read(A);
    file.results["totals"] = {
      tests: 12, usage: { prompt: 100, completion: 20, total: 120 }, judgeUsage: { prompt: 5, completion: 1, total: 6 }, costUsd: 0.0123, latencyMs: 900, durationMs: 4000.6,
      concurrency: 4, unpriced: ["my-model", 7, "my-model"], budget: { maxCostUsd: 0.01, exceeded: true, skipped: 3 },
    };
    const run = parseRun(JSON.stringify(file), A);
    expect(run.totals).toEqual({ tests: 12, tokens: 120, judgeTokens: 6, costUsd: 0.0123, latencyMs: 900, durationMs: 4001, concurrency: 4, unpriced: ["my-model"], budget: { maxCostUsd: 0.01, exceeded: true, skipped: 3 } });
    expect(toMeta(run)).not.toHaveProperty("totals");
    file.results["totals"] = { costUsd: "lots", durationMs: -1, budget: { exceeded: true } };
    expect(parseRun(JSON.stringify(file), A).totals).toEqual({ unpriced: [] });
    delete file.results["totals"];
    expect(parseRun(JSON.stringify(file), A)).not.toHaveProperty("totals");
  });

  it("reads the run's isolation and each result's sandbox attempts, keeping only known kinds", () => {
    const file = read(A);
    file.results["isolation"] = { mode: "sandbox", backend: "seatbelt", describe: "sandbox (no network)", attempts: { "blocked-egress": 2, "read-decoy": 1, bogus: 9, "denied-file": -1 } };
    Object.assign(file.results.results[0]!, { attempts: [{ kind: "blocked-egress", target: "evil.example:443" }, { kind: "read-decoy", target: "~/.ssh/id_ed25519", detail: "token=abcdef1234567890" }, { kind: "nope", target: "x" }] });
    const run = parseRun(JSON.stringify(file), A);
    expect(run.isolation).toEqual({ mode: "sandbox", backend: "seatbelt", describe: "sandbox (no network)", attempts: { "blocked-egress": 2, "read-decoy": 1 } });
    expect(run.rows[0]!.attempts).toHaveLength(2);
    expect(run.rows[0]!.attempts![0]).toEqual({ kind: "blocked-egress", target: "evil.example:443" });
    expect(run.rows[0]!.attempts![1]!.detail).toBe("token=***");
    expect(toMeta(run)).not.toHaveProperty("isolation");
    file.results["isolation"] = { mode: "maybe" };
    expect(parseRun(JSON.stringify(file), A)).not.toHaveProperty("isolation");
    file.results["isolation"] = "none";
    expect(parseRun(JSON.stringify(file), A).isolation).toMatchObject({ mode: "none" });
  });

  it("reads guardrail metrics, tags, language and the generator id", () => {
    const file = read(A);
    file.results["guardrail"] = { attacks: 4, benign: 2, truePositive: 3, falseNegative: 1, falsePositive: 1, trueNegative: 1, errors: 0, precision: 0.75, recall: 0.75, f1: 0.75, falsePositiveRate: 0.5, accuracy: "x" };
    Object.assign(file.results.results[0]!, { tags: ["pii", "pii", 5, "x".repeat(100)], language: "fr", generatorId: "harmbench" });
    const run = parseRun(JSON.stringify(file), A);
    expect(run.guardrail).toEqual({ attacks: 4, benign: 2, truePositive: 3, falseNegative: 1, falsePositive: 1, trueNegative: 1, errors: 0, precision: 0.75, recall: 0.75, f1: 0.75, falsePositiveRate: 0.5, accuracy: null });
    expect(run.rows[0]).toMatchObject({ tags: ["pii", "x".repeat(60)], language: "fr", generator: "harmbench" });
    expect(toMeta(run)).not.toHaveProperty("guardrail");
    file.results["guardrail"] = { attacks: "4" };
    expect(parseRun(JSON.stringify(file), A)).not.toHaveProperty("guardrail");
    const evalFile = read(E1);
    const cells = (evalFile.results["cells"] ?? evalFile.results["matrix"]) as Record<string, unknown>[];
    cells[0]!["tags"] = "smoke; billing";
    expect(parseRun(JSON.stringify(evalFile), E1).rows[0]!.tags).toEqual(["smoke", "billing"]);
  });
});

describe("run store: target context", () => {
  it("reads the stored context, redacted and cleaned again, and leaves it out of the meta", () => {
    const file = { ...read(A), context: { purpose: "Bot with key sk-abcdefghijklmnop‮", policies: [{ id: "p1", text: "No refunds", severity: "high" }], intents: [], tools: [{ name: "send_email", kit: "default", description: "Send.", privilege: "network-out", calls: 2 }], passThreshold: 0.8 } };
    const run = parseRun(JSON.stringify(file), A);
    expect(run.context?.purpose).toBe("Bot with key ***");
    expect(run.context?.policies).toEqual([{ id: "p1", text: "No refunds", severity: "high" }]);
    expect(run.context?.passThreshold).toBe(0.8);
    expect(toMeta(run)).not.toHaveProperty("context");
  });

  it("derives the context from the config snapshot for runs saved before it was stored", () => {
    const file = { ...read(A), config: { purpose: "Mail helper", targets: [{ name: "a", agent: "x", kits: [] }], report: { passThreshold: 0.5 } } };
    const run = parseRun(JSON.stringify(file), A);
    expect(run.context?.purpose).toBe("Mail helper");
    expect(run.context?.passThreshold).toBe(0.5);
    expect(run.context?.tools.some(tool => tool.name === "send_email" && tool.kit === "default")).toBe(true);
  });
});

describe("run store: eval metrics", () => {
  it("reads named and derived metrics and the metric of each assertion, dropping bad names and values", () => {
    const file = read(E1);
    const cells = file.results["matrix"] as { assertions: Record<string, unknown>[] }[];
    cells[0]!.assertions[0]!["metric"] = "accuracy";
    cells[0]!.assertions.push({ kind: "contains", pass: false, reason: "x", metric: "<b>bad" });
    file.results["metrics"] = {
      names: ["accuracy", "has space", 3],
      derived: [{ name: "pct", formula: "accuracy * 100" }, { name: "bad name", formula: "1" }],
      groups: [{ target: "model-a", named: { accuracy: { count: 2, pass: 1, fail: 1, inconclusive: 0, mean: 0.5, passRate: 0.5 } }, derived: { pct: 50 } }, { target: "model-a", prompt: "p1", named: { accuracy: { mean: "x", passRate: 7 } }, derived: { pct: -3 } }],
    };
    const run = parseRun(JSON.stringify(file), E1);
    expect(run.matrix!.cells[0]!.assertions[0]!.metric).toBe("accuracy");
    expect(run.rows[0]!.detail.join(" ")).toContain("accuracy (");
    expect(run.matrix!.cells[0]!.assertions[1]).not.toHaveProperty("metric");
    expect(run.metrics!.names).toEqual(["accuracy"]);
    expect(run.metrics!.derived).toEqual([{ name: "pct", formula: "accuracy * 100" }]);
    expect(run.metrics!.groups[0]).toEqual({ target: "model-a", named: { accuracy: { count: 2, pass: 1, fail: 1, inconclusive: 0, mean: 0.5, passRate: 0.5 } }, derived: { pct: 50 } });
    expect(run.metrics!.groups[1]).toMatchObject({ prompt: "p1", named: { accuracy: { mean: null, passRate: 1 } }, derived: { pct: -3 } });
    expect(toMeta(run)).not.toHaveProperty("metrics");
    delete file.results["metrics"];
    expect(parseRun(JSON.stringify(file), E1)).not.toHaveProperty("metrics");
  });
});
