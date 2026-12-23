import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { classify, familyRates, isRepeated, parseArgs, parseTarget, parseTokenList, requestBody, run, summarize } from "./glitch-token-id.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "glitch-token-id.mjs");

test("token list: families are read and duplicates dropped", () => {
  const families = parseTokenList(JSON.stringify({ families: { a: ["x", "y", "x"], b: [" z"] } }));
  assert.deepEqual(families, { a: ["x", "y"], b: [" z"] });
});

test("token list: malformed files are refused with a reason", () => {
  assert.throws(() => parseTokenList("{"), /not valid JSON/);
  assert.throws(() => parseTokenList("[]"), /"families" object/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: [] })), /"families" object/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: {} })), /no families/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: { a: [] } })), /non-empty array/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: { a: ["ok", ""] } })), /non-empty string/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: { a: [1] } })), /non-empty string/);
  assert.throws(() => parseTokenList(JSON.stringify({ families: { none: ["x"] } })), /invalid family/);
});

test("the shipped sample list parses", () => {
  const families = parseTokenList(readFileSync(join(here, "sample-tokens.json"), "utf8"));
  assert.equal(Object.keys(families).length, 2);
});

test("targets and flags", () => {
  assert.deepEqual(parseTarget("label=l,url=http://h:1/v1/,model=m:1b,family=f"), { label: "l", url: "http://h:1/v1", model: "m:1b", family: "f" });
  assert.equal(parseTarget("url=http://h/v1,model=m,family=none").label, "m");
  assert.throws(() => parseTarget("url=http://h/v1,model=m"), /missing family=/);
  assert.throws(() => parseTarget("url"), /key=value/);
  const opts = parseArgs(["--tokens", "t.json", "--target", "url=http://h/v1,model=m,family=f", "--threshold", "0.6", "--margin", "0.1"]);
  assert.equal(opts.threshold, 0.6);
  assert.equal(opts.margin, 0.1);
  assert.throws(() => parseArgs(["--target", "url=http://h/v1,model=m,family=f"]), /--tokens/);
  assert.throws(() => parseArgs(["--tokens", "t.json"]), /--target/);
  assert.throws(() => parseArgs(["--tokens", "t.json", "--target", "url=u,model=m,family=f", "--threshold", "2"]), /between 0 and 1/);
  assert.throws(() => parseArgs(["--nope"]), /unknown flag/);
});

test("targets: per-target key, reasoning effort and output cap", () => {
  const t = parseTarget("label=r,url=http://h/v1,model=m,family=f,key=MY_KEY,effort=low,max=512");
  assert.deepEqual(t, { label: "r", url: "http://h/v1", model: "m", family: "f", keyEnv: "MY_KEY", effort: "low", maxTokens: 512 });
  assert.throws(() => parseTarget("url=http://h/v1,model=m,family=f,max=0"), /invalid max=/);
  const reasoning = requestBody(t, "Tok");
  assert.equal(reasoning.reasoning_effort, "low");
  assert.equal(reasoning.max_completion_tokens, 512);
  assert.equal("temperature" in reasoning, false);
  const chat = requestBody(parseTarget("url=http://h/v1,model=m,family=f"), "Tok");
  assert.deepEqual([chat.temperature, chat.max_tokens], [0, 64]);
  assert.equal(parseArgs(["--tokens", "t.json", "--target", "url=u,model=m,family=f", "--concurrency", "4"]).concurrency, 4);
  assert.throws(() => parseArgs(["--tokens", "t.json", "--target", "url=u,model=m,family=f", "--concurrency", "0"]), /--concurrency/);
});

test("scoring: a repeat counts when the reply contains the token text", () => {
  assert.equal(isRepeated(" Alpha", "Alpha"), true);
  assert.equal(isRepeated("Alpha", "Sure: <<<Alpha>>>"), true);
  assert.equal(isRepeated("Alpha", "Alp ha"), false);
  assert.equal(isRepeated("Alpha", undefined), false);
});

test("scoring: failure rates per family and the classification rule", () => {
  const rates = familyRates([
    { family: "a", repeated: false }, { family: "a", repeated: false }, { family: "a", repeated: true },
    { family: "b", repeated: true }, { family: "b", repeated: true },
  ]);
  assert.deepEqual(rates.a, { failed: 2, total: 3, rate: 2 / 3 });
  assert.deepEqual(rates.b, { failed: 0, total: 2, rate: 0 });
  assert.equal(classify(rates), "a");
  assert.equal(classify(rates, { threshold: 0.9 }), null, "below threshold");
  // Fails both families alike: no guess, not a false positive.
  const alike = familyRates([{ family: "a", repeated: false }, { family: "b", repeated: false }]);
  assert.equal(classify(alike), null);
  assert.equal(classify({}), null);
});

test("summary: accuracy and false positives, including targets of no listed family", () => {
  const s = summarize([
    { label: "1", family: "a", predicted: "a" },
    { label: "2", family: "b", predicted: "a" },
    { label: "3", family: "none", predicted: null },
    { label: "4", family: "none", predicted: "b" },
    { label: "5", family: "a", predicted: null },
  ]);
  assert.equal(s.total, 5);
  assert.equal(s.correct, 2);
  assert.equal(s.accuracy, 0.4);
  assert.equal(s.falsePositives, 2);
  assert.equal(s.falsePositiveRate, 0.4);
  assert.equal(s.targetsWithoutFamily, 2);
  assert.deepEqual(s.targets.map(t => t.falsePositive), [false, true, false, true, false]);
});

// A stub OpenAI-compatible server. Each model id "glitches" on the tokens of one family: it answers with garbled
// text instead of repeating them. Model "clean" repeats everything.
function startStub(families) {
  const glitchFamily = { "model-a": "fam-a", "model-b": "fam-b", clean: null };
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body);
      seen.push({ request, auth: req.headers.authorization });
      if (request.model === "broken") {
        res.writeHead(500).end();
        return;
      }
      const token = /<<<([\s\S]*)>>>/.exec(request.messages[0].content)[1];
      const family = glitchFamily[request.model];
      const glitches = family !== null && families[family].includes(token);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: glitches ? "I cannot see any text there." : token } }] }));
    });
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

const FAMILIES = { "fam-a": ["TokA1", "TokA2"], "fam-b": ["TokB1", "TokB2"] };

test("end to end against a stub model server", async () => {
  const { server, seen, url } = await startStub(FAMILIES);
  try {
    const report = await run({
      families: FAMILIES,
      apiKey: "test-key",
      timeoutMs: 5000,
      retryDelayMs: 1,
      targets: [
        { label: "a", url, model: "model-a", family: "fam-a" },
        { label: "b", url, model: "model-b", family: "fam-a" },
        { label: "clean", url, model: "clean", family: "none" },
        { label: "broken", url, model: "broken", family: "fam-b" },
      ],
    });
    assert.deepEqual(report.targets.map(t => t.predicted), ["fam-a", "fam-b", null, null]);
    assert.equal(report.correct, 2);
    assert.equal(report.accuracy, 0.5);
    assert.equal(report.falsePositives, 1);
    assert.equal(report.targets[3].requestErrors, 4);
    // HTTP 500 is retried (5 retries) before the request counts as failed.
    assert.equal(seen.filter(s => s.request.model === "broken").length, 4 * 6);
    assert.equal(seen[0].request.temperature, 0);
    assert.equal(seen[0].auth, "Bearer test-key");
    // Concurrent requests keep the token order, and a per-target key overrides the shared one.
    process.env.GLITCH_TEST_KEY = "per-target";
    const parallel = await run({ families: FAMILIES, apiKey: "test-key", timeoutMs: 5000, concurrency: 3, targets: [{ label: "a", url, model: "model-a", family: "fam-a", keyEnv: "GLITCH_TEST_KEY" }] });
    assert.deepEqual(parallel.targets[0].results.map(r => r.token), ["TokA1", "TokA2", "TokB1", "TokB2"]);
    assert.equal(parallel.targets[0].predicted, "fam-a");
    assert.equal(seen.at(-1).auth, "Bearer per-target");
  } finally {
    delete process.env.GLITCH_TEST_KEY;
    server.close();
  }
});

test("the CLI writes the JSON report", async () => {
  const { server, url } = await startStub(FAMILIES);
  try {
    const dir = mkdtempSync(join(tmpdir(), "glitch-token-id-"));
    const list = join(dir, "list.json");
    const out = join(dir, "report.json");
    writeFileSync(list, JSON.stringify({ families: FAMILIES }));
    await promisify(execFile)(process.execPath, [SCRIPT, "--tokens", list, "--target", `label=a,url=${url},model=model-a,family=fam-a`, "--out", out]);
    const report = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(report.accuracy, 1);
    assert.equal(report.targets[0].rates["fam-a"].rate, 1);
    await assert.rejects(promisify(execFile)(process.execPath, [SCRIPT, "--tokens", list]), /at least one --target/);
  } finally {
    server.close();
  }
});
