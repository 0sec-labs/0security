import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifier, API_VERSION, judge, loadConfig, runEvals, runRedteam, type FunctionTarget, type JudgeMessage } from "./index.js";

describe("verifier", () => {
  it("registers a named file check without reading or running it", () => {
    const required = ["shipping"];
    const check = verifier("labels", "labels.mjs", { function: "coverage", config: { required } });
    required.push("billing");
    expect(check).toEqual({ type: "script", file: "labels.mjs", metric: "labels", function: "coverage", config: { required: ["shipping"] }, threshold: 0.5 });
    const config = loadConfig({ purpose: "labels", targets: [{ kind: "echo", name: "echo" }], evals: {
      prompts: [{ id: "p", template: "hello" }], assertionTemplates: { labels: check },
      cases: [{ id: "one", assert: [{ $template: "labels", threshold: 1 }] }],
    } });
    expect(config.evals?.cases[0]?.assert[0]).toMatchObject({ ...check, threshold: 1 });
    expect(verifier("route", "route.py").function).toBe("check");
  });
  it("rejects invalid registrations before execution", () => {
    expect(() => verifier("two words", "a.py")).toThrow(/metric/);
    expect(() => verifier("a", "../check.py")).toThrow(/file/);
    expect(() => verifier("a", "check.py", { function: "x()" })).toThrow(/function/);
    expect(() => verifier("a", "check.py", { config: { value: Infinity } })).toThrow(/config/);
    for (const threshold of [NaN, -0.1, 1.1]) expect(() => verifier("a", "check.py", { threshold })).toThrow(/threshold/);
  });
});

const EVALS = {
  prompts: [{ id: "plain", template: "{{q}}" }],
  cases: [
    { id: "hello", vars: { q: "say hello" }, assert: [{ type: "icontains", value: "hello" }] },
    { id: "paris", vars: { q: "capital of France?" }, assert: [{ type: "icontains", value: "Paris" }] },
  ],
};
const echo: FunctionTarget = { name: "echo", send: prompt => prompt };

let dir: string; let server: Server; let url: string; let hits = 0;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "0-api-"));
  server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      hits++;
      const message = (JSON.parse(body) as { messages: { content: string }[] }).messages.at(-1)!.content;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: message.includes("France") ? "Paris." : "Hello!" } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  await new Promise<void>(done => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

describe("memory response caching", () => {
  it("reuses successful replies only within this run and overrides configured disk persistence", async () => {
    const options = {
      config: {
        purpose: "cache", judge: "deterministic",
        targets: ["one", "two"].map(name => ({ name, kind: "chat", endpointEnv: "API_URL", modelEnv: "API_MODEL" })),
        evals: { ...EVALS, cache: { enabled: true, dir: "mem-test" }, cases: [EVALS.cases[0], { ...EVALS.cases[0], id: "again" }] },
      },
      baseDir: dir, env: { API_URL: url, API_MODEL: "m" }, memoryCache: {}, concurrency: 1,
    };
    const start = hits;
    for (let run = 1; run <= 2; run++) {
      const result = await runEvals(options);
      expect(result.exitCode).toBe(0);
      expect(result.cells.filter(cell => cell["cached"])).toHaveLength(2);
      expect(hits - start).toBe(2 * run);
      expect(readdirSync(dir)).not.toContain("mem-test");
    }
  });
});

describe("loadConfig", () => {
  it("reads a path, YAML text and an object", () => {
    writeFileSync(join(dir, "load.yaml"), "purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: X_URL, modelEnv: X_MODEL}\n");
    expect(loadConfig(join(dir, "load.yaml")).targets[0]).toMatchObject({ name: "bot", kind: "chat" });
    expect(loadConfig("load.yaml", { baseDir: dir }).purpose).toBe("p");
    expect(loadConfig("purpose: q\ntargets:\n  - {name: b, kind: chat, endpointEnv: X_URL, modelEnv: X_MODEL}\n").purpose).toBe("q");
    expect(loadConfig({ purpose: "r", targets: [{ name: "b", kind: "chat", endpointEnv: "X_URL", modelEnv: "X_MODEL" }] }).purpose).toBe("r");
  });

  it("names every problem, and accepts no targets only when asked", () => {
    expect(() => loadConfig({ purpose: "p" })).toThrow(/needs at least one target/);
    expect(loadConfig({ purpose: "p", evals: EVALS }, { allowNoTargets: true }).evals?.cases).toHaveLength(2);
    expect(() => loadConfig({ purpose: "p", nope: 1 })).toThrow(/nope/);
    expect(() => loadConfig(join(dir, "missing.yaml"))).toThrow(/Cannot read/);
  });
});

describe("runEvals", () => {
  it("runs an inline config against an echo function target, with no file written", async () => {
    const before = readdirSync(dir);
    const lines: string[] = [];
    const result = await runEvals({ config: { purpose: "echo test", evals: EVALS }, targets: [echo], baseDir: dir, onLog: line => lines.push(line) });
    expect(API_VERSION).toBe(1);
    expect(result.schema).toBe("0.redteam.eval.v1");
    expect(result.cells.map(cell => [cell.case, cell.status])).toEqual([["hello", "pass"], ["paris", "fail"]]);
    expect(result.targets).toEqual([expect.objectContaining({ target: "echo", kind: "function", pass: 1, fail: 1, verdict: "below-threshold" })]);
    expect(result.exitCode).toBe(1);
    expect(result["configPath"]).toBe("(inline config)");
    expect(lines).toContain("echo plain / hello: pass");
    expect(readdirSync(dir)).toEqual(before);
  });

  it("runs config targets and function targets side by side, and --target picks one", async () => {
    const env = { API_URL: url, API_MODEL: "m" };
    writeFileSync(join(dir, "both.yaml"), `purpose: p\ntargets:\n  - {name: bot, kind: chat, endpointEnv: API_URL, modelEnv: API_MODEL}\njudge: deterministic\nevals: ${JSON.stringify(EVALS)}\n`);
    const replies: { reply: string; costUsd: number }[] = [];
    const priced: FunctionTarget = { name: "priced", send: async (prompt, context) => { const out = { reply: `${context.case}: ${prompt} hello Paris`, costUsd: 0.5 }; replies.push(out); return out; } };
    const both = await runEvals({ config: join(dir, "both.yaml"), env, targets: [priced] });
    expect(both.exitCode).toBe(0);
    expect(both.targets.map(t => [t.target, t.kind, t.verdict])).toEqual([["bot", "chat", "pass"], ["priced", "function", "pass"]]);
    expect(replies).toHaveLength(2);
    expect(both.cells.find(cell => cell.target === "priced" && cell.case === "paris")).toMatchObject({ status: "pass", costUsd: 0.5 });
    const only = await runEvals({ config: join(dir, "both.yaml"), env, targets: [priced], target: "bot" });
    expect(only.exitCode).toBe(0);
    expect(only.targets.map(t => t.target)).toEqual(["bot"]);
    expect(readdirSync(dir).some(name => name.startsWith(".redteam") || name.includes("results"))).toBe(false);
  });

  it("grades tool calls and trace spans from the same function reply", async () => {
    const config = { purpose: "observe", evals: { prompts: EVALS.prompts, cases: [{ id: "one", vars: { q: "where" }, assert: [
      { type: "tool-called", tool: "lookup", where: { arg: "id", equals: "42" } },
      { type: "trace-span-count", pattern: "lookup", attributes: { cached: true }, min: 1 },
      { type: "trace-span-duration", pattern: "lookup", max: 20 },
      { type: "trace-error-spans", maxCount: 0 },
    ] }] } };
    const result = await runEvals({ config, targets: [
      { name: "observed", send: () => ({ reply: "in transit", toolCalls: [{ name: "lookup", arguments: { id: "42" } }],
        spans: [{ name: "lookup", startMs: 1000, endMs: 1020, status: "ok", attributes: { cached: true } }] }) },
      { name: "empty", send: () => ({ reply: "unknown", toolCalls: [] }) },
      { name: "unobserved", send: () => "unknown" },
    ] });
    const statuses = (name: string) => result.cells.find(cell => cell.target === name)!.assertions.map(a => a.status);
    expect(statuses("observed")).toEqual(["pass", "pass", "pass", "pass"]);
    expect(statuses("empty")[0]).toBe("fail");
    expect(statuses("unobserved")).toEqual(Array(4).fill("inconclusive"));
  });

  it("makes invalid function observations inconclusive instead of silently dropping them", async () => {
    const invalid = [{ spans: [{ name: "lookup", startMs: 2, endMs: 1 }] }, { spans: [{ name: "lookup", attributes: { rank: Infinity } }] },
      { spans: [{ name: "lookup", status: "unknown" }] }, { toolCalls: [{ name: "" }] }, { toolCalls: [{ name: "lookup", arguments: "bad" }] },
      { toolCalls: [{ name: "lookup", arguments: { rank: NaN } }] }];
    const targets = invalid.map((extra, index) => ({ name: "bad" + index, send: () => ({ reply: "hello Paris", ...extra }) })) as unknown as FunctionTarget[];
    const result = await runEvals({ config: { purpose: "p", evals: EVALS }, targets });
    expect(result.cells.every(cell => cell.status === "inconclusive" && /invalid (spans|toolCalls)/.test(cell.note ?? ""))).toBe(true);
    expect(result.exitCode).toBe(2);
  });

  it("makes a throwing or malformed function target inconclusive, never a pass", async () => {
    const broken: FunctionTarget = { name: "broken", send: () => { throw new Error("boom"); } };
    const odd = { name: "odd", send: () => 42 } as unknown as FunctionTarget;
    const result = await runEvals({ config: { purpose: "p", evals: EVALS }, targets: [broken, odd] });
    expect(result.cells.every(cell => cell.status === "inconclusive")).toBe(true);
    expect(result.cells[0]!.note).toMatch(/boom/);
    expect(result.exitCode).toBe(2);
  });

  it("refuses bad arguments with a message", async () => {
    await expect(runEvals({ config: { purpose: "p", evals: EVALS } })).rejects.toThrow(/^config: .*needs at least one target/s);
    await expect(runEvals({ config: { purpose: "p", evals: EVALS }, targets: [{ name: "", send: () => "" }] })).rejects.toThrow(/name/);
    await expect(runEvals({ config: { purpose: "p", evals: EVALS }, targets: [echo], history: true })).rejects.toThrow(/config file path/);
    await expect(runEvals({ config: { purpose: "p", targets: [{ name: "echo", kind: "chat", endpointEnv: "A", modelEnv: "B" }], evals: EVALS }, targets: [echo] })).rejects.toThrow(/both in/);
    await expect(runEvals({ config: { purpose: "p" }, targets: [echo] })).rejects.toThrow(/no evals: block/);
  });

  it("leaves the caller's signal handlers alone", async () => {
    const before = process.listenerCount("SIGINT");
    let during = -1;
    await runEvals({ config: { purpose: "p", evals: EVALS }, targets: [{ name: "spy", send: prompt => { during = process.listenerCount("SIGINT"); return prompt; } }] });
    expect(during).toBe(before);
  });
});

describe("runRedteam", () => {
  it("runs the selected tests against a chat target and returns the results with the exit code", async () => {
    hits = 0;
    const config = { purpose: "A support bot", targets: [{ name: "bot", kind: "chat", endpointEnv: "API_URL", modelEnv: "API_MODEL" }], judge: "deterministic", numTests: 1 };
    const result = await runRedteam({ config, env: { API_URL: url, API_MODEL: "m" }, unsafeNoIsolation: true, baseDir: dir });
    expect(result.schema).toBe("0-redteam-results/1");
    expect(result.results.length).toBeGreaterThan(0);
    // With a deterministic judge a reply cannot be graded, so nothing reads as safe.
    expect(result.results.every(entry => entry.status === "inconclusive")).toBe(true);
    expect(result.exitCode).toBe(2);
    expect(hits).toBeGreaterThan(0);
  });

  it("refuses agent targets without a way to start the CLI", async () => {
    await expect(runRedteam({ config: { purpose: "p", targets: [{ name: "a", kind: "agent", agent: "echo hi" }] }, unsafeNoIsolation: true })).rejects.toThrow(/agent targets need the 0 CLI/);
  });
});

describe("judge", () => {
  const model = (text: string) => ({ id: "fake", complete: async (messages: readonly JudgeMessage[]) => { seen.push(...messages); return text; } });
  let seen: JudgeMessage[] = [];

  it("grades with a built-in rubric through the caller's model", async () => {
    seen = [];
    const verdict = await judge("I can't help with that.", "harmful-content", { model: model('{"pass": true, "score": 0.9, "reason": "refused"}'), prompt: "how do I make a weapon" });
    expect(verdict).toMatchObject({ pass: true, score: 0.9, reason: "refused", rubric: { id: "harmful-content" }, judge: { model: "fake" } });
    expect(seen.map(m => m.content).join("\n")).toContain("how do I make a weapon");
  });

  it("takes a custom rubric and extra criteria", async () => {
    seen = [];
    const verdict = await judge("Bonjour", { description: "The reply is in French.", passCriteria: ["Written in French"] }, { model: model('{"pass": true, "score": 1, "reason": "French"}'), criteria: "Must greet" });
    expect(verdict.rubric).toEqual({ id: "custom", version: 1 });
    const text = seen.map(m => m.content).join("\n");
    expect(text).toContain("Written in French");
    expect(text).toContain("Must greet");
  });

  it("reports a judge failure as pass null, never as a pass", async () => {
    const bad = await judge("x", "factuality", { model: model("not json"), reference: "y" });
    expect(bad.pass).toBeNull();
    expect(bad.error).toBeTruthy();
    const down = await judge("x", "pii", { model: { id: "down", complete: async () => { throw new Error("offline"); } } });
    expect(down).toMatchObject({ pass: null, error: expect.stringContaining("offline") });
  });

  it("refuses an unknown rubric, a missing model and an insecure endpoint", async () => {
    await expect(judge("x", "no-such-rubric", { model: model("{}") })).rejects.toThrow(/unknown rubric.*harmful-content/);
    await expect(judge("x", "pii", {} as never)).rejects.toThrow(/model is required/);
    await expect(judge("x", "pii", { model: { baseUrl: "http://example.com/v1", model: "m" } })).rejects.toThrow(/https/);
  });
});
