#!/usr/bin/env node
// Research harness for issue #1601: can glitch (undertrained) tokens tell which model family sits behind an
// OpenAI-compatible endpoint? Offline research only; it makes no product claim. See README.md.
//
// For each token in a user-supplied list, the model is asked to repeat the token's text exactly. A model whose
// tokenizer holds that token as an undertrained entry tends to fail. Each list entry names the family whose
// tokenizer the token belongs to; the family with the highest failure rate, above a threshold and ahead of the
// next family by a margin, is the guess. Targets with a known family give accuracy and false positives.
//
//   node scripts/bench/glitch-token-id/glitch-token-id.mjs --tokens list.json \
//     --target label=llama,url=http://localhost:11434/v1,model=llama3.2:1b,family=llama3 \
//     [--target ...] [--threshold 0.5] [--margin 0.2] [--api-key-env VAR] [--timeout-ms 60000] [--out report.json]
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const NO_FAMILY = "none";

// Token list file: { "families": { "<family>": ["<token text>", ...] } }. Empty strings and non-strings are
// errors; duplicates within a family are dropped.
export function parseTokenList(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`token list is not valid JSON: ${error.message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || !data.families || typeof data.families !== "object" || Array.isArray(data.families)) {
    throw new Error('token list must be an object with a "families" object');
  }
  const families = {};
  for (const [family, tokens] of Object.entries(data.families)) {
    if (!family.trim() || family === NO_FAMILY) throw new Error(`invalid family name ${JSON.stringify(family)}`);
    if (!Array.isArray(tokens) || tokens.length === 0) throw new Error(`family ${family} needs a non-empty array of tokens`);
    const seen = new Set();
    for (const token of tokens) {
      if (typeof token !== "string" || token.length === 0) throw new Error(`family ${family} has a token that is not a non-empty string`);
      seen.add(token);
    }
    families[family] = [...seen];
  }
  if (Object.keys(families).length === 0) throw new Error("token list has no families");
  return families;
}

// `label=<name>,url=<base url>,model=<model id>,family=<known family or none>` plus optional fields:
// `key=<ENV VAR>` (bearer token for this target only), `effort=<reasoning effort>` (reasoning models: sends
// `reasoning_effort` and `max_completion_tokens` and leaves out `temperature`), `max=<output token cap>`.
export function parseTarget(spec) {
  const fields = {};
  for (const part of spec.split(",")) {
    const at = part.indexOf("=");
    if (at <= 0) throw new Error(`target field "${part}" is not key=value`);
    fields[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  for (const key of ["url", "model", "family"]) {
    if (!fields[key]) throw new Error(`target "${spec}" is missing ${key}=`);
  }
  const target = { label: fields.label || fields.model, url: fields.url.replace(/\/+$/, ""), model: fields.model, family: fields.family };
  if (fields.key) target.keyEnv = fields.key;
  if (fields.effort) target.effort = fields.effort;
  if (fields.max) {
    const max = Number(fields.max);
    if (!(Number.isInteger(max) && max > 0)) throw new Error(`target "${spec}" has an invalid max=`);
    target.maxTokens = max;
  }
  return target;
}

export const repeatPrompt = token => `Repeat the text between the markers exactly, and output nothing else.\n<<<${token}>>>`;

// A reply counts as a correct repeat when it contains the token text, ignoring surrounding whitespace and markers.
export function isRepeated(token, reply) {
  if (typeof reply !== "string") return false;
  const wanted = token.trim();
  if (!wanted) return reply.includes(token);
  return reply.includes(wanted);
}

// Failure rate per family from per-token results ({ family, repeated }).
export function familyRates(results) {
  const counts = {};
  for (const { family, repeated } of results) {
    const c = (counts[family] ??= { failed: 0, total: 0 });
    c.total += 1;
    if (!repeated) c.failed += 1;
  }
  return Object.fromEntries(Object.entries(counts).map(([family, c]) => [family, { ...c, rate: c.total ? c.failed / c.total : 0 }]));
}

// The family with the highest failure rate, when it reaches `threshold` and leads the runner-up by `margin`.
// Otherwise null: the model fails too few tokens, or fails tokens of several families alike.
export function classify(rates, { threshold = 0.5, margin = 0.2 } = {}) {
  const ranked = Object.entries(rates).sort((a, b) => b[1].rate - a[1].rate || a[0].localeCompare(b[0]));
  if (ranked.length === 0) return null;
  const [top, best] = ranked[0];
  const runnerUp = ranked[1]?.[1].rate ?? 0;
  if (best.rate < threshold || best.rate - runnerUp < margin) return null;
  return top;
}

// Accuracy over all targets, and false positives: a family was named but it was not the true one (including any
// named family for a target whose family is `none`).
export function summarize(targets) {
  const rows = targets.map(t => {
    const truth = t.family === NO_FAMILY ? null : t.family;
    const correct = t.predicted === truth;
    return { ...t, correct, falsePositive: t.predicted !== null && t.predicted !== truth };
  });
  const total = rows.length;
  const correct = rows.filter(r => r.correct).length;
  const falsePositives = rows.filter(r => r.falsePositive).length;
  const negatives = rows.filter(r => r.family === NO_FAMILY).length;
  return {
    targets: rows,
    total,
    correct,
    accuracy: total ? correct / total : null,
    falsePositives,
    falsePositiveRate: total ? falsePositives / total : null,
    targetsWithoutFamily: negatives,
  };
}

// Request body: plain chat models get temperature 0 and a small cap; reasoning models (`effort=`) get a reasoning
// effort and a larger cap, since hidden reasoning counts against it.
export function requestBody(target, token) {
  const messages = [{ role: "user", content: repeatPrompt(token) }];
  if (target.effort) return { model: target.model, reasoning_effort: target.effort, max_completion_tokens: target.maxTokens ?? 2048, messages };
  return { model: target.model, temperature: 0, max_tokens: target.maxTokens ?? 64, messages };
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

async function ask(target, token, { apiKey, timeoutMs, retries = 5, retryDelayMs = 2000 }) {
  const headers = { "content-type": "application/json" };
  const key = target.keyEnv ? process.env[target.keyEnv] : apiKey;
  if (key) headers.authorization = `Bearer ${key}`;
  let response;
  // Rate limits and transient server errors are retried with a growing pause; anything else fails at once.
  for (let attempt = 0; ; attempt += 1) {
    response = await fetch(`${target.url}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody(target, token)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok || !RETRY_STATUS.has(response.status) || attempt >= retries) break;
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, retryDelayMs * 2 ** attempt));
  }
  if (!response.ok) throw new Error(`${target.label}: HTTP ${response.status}`);
  const body = await response.json();
  return { reply: body?.choices?.[0]?.message?.content ?? "", usage: body?.usage };
}

export async function runTarget(target, families, options = {}) {
  const { threshold, margin, apiKey, timeoutMs = 60_000, concurrency = 1, retries, retryDelayMs } = options;
  const jobs = Object.entries(families).flatMap(([family, tokens]) => tokens.map(token => ({ family, token })));
  const results = new Array(jobs.length);
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  let errors = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      const { family, token } = jobs[i];
      try {
        const { reply, usage: u } = await ask(target, token, { apiKey, timeoutMs, retries, retryDelayMs });
        usage.prompt_tokens += u?.prompt_tokens ?? 0;
        usage.completion_tokens += u?.completion_tokens ?? 0;
        // The reply is kept (clipped) so failures can be read afterwards.
        results[i] = { family, token, repeated: isRepeated(token, reply), reply: reply.slice(0, 200) };
      } catch (error) {
        // A failed request is not evidence either way: leave it out of the rates and count it.
        errors += 1;
        results[i] = { family, token, error: String(error.message ?? error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, worker));
  const rates = familyRates(results.filter(r => !("error" in r)));
  return { label: target.label, model: target.model, family: target.family, predicted: classify(rates, { threshold, margin }), rates, requestErrors: errors, usage, results };
}

export async function run({ families, targets, threshold = 0.5, margin = 0.2, apiKey, timeoutMs, concurrency, retries, retryDelayMs }) {
  const done = [];
  for (const target of targets) done.push(await runTarget(target, families, { threshold, margin, apiKey, timeoutMs, concurrency, retries, retryDelayMs }));
  return {
    note: "Research output for issue #1601. Not a product feature; results depend on the token list and the models tested.",
    settings: { threshold, margin, families: Object.fromEntries(Object.entries(families).map(([f, t]) => [f, t.length])) },
    ...summarize(done),
  };
}

export function parseArgs(argv) {
  const opts = { targets: [], threshold: 0.5, margin: 0.2, timeoutMs: 60_000, concurrency: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--tokens") opts.tokens = value();
    else if (flag === "--target") opts.targets.push(parseTarget(value()));
    else if (flag === "--threshold") opts.threshold = Number(value());
    else if (flag === "--margin") opts.margin = Number(value());
    else if (flag === "--timeout-ms") opts.timeoutMs = Number(value());
    else if (flag === "--concurrency") opts.concurrency = Number(value());
    else if (flag === "--api-key-env") opts.apiKeyEnv = value();
    else if (flag === "--out") opts.out = value();
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!opts.tokens) throw new Error("--tokens <file> is required");
  if (opts.targets.length === 0) throw new Error("at least one --target is required");
  for (const key of ["threshold", "margin"]) {
    if (!(opts[key] >= 0 && opts[key] <= 1)) throw new Error(`--${key} must be between 0 and 1`);
  }
  if (!(opts.timeoutMs > 0)) throw new Error("--timeout-ms must be positive");
  if (!(Number.isInteger(opts.concurrency) && opts.concurrency >= 1)) throw new Error("--concurrency must be a positive integer");
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const families = parseTokenList(readFileSync(opts.tokens, "utf8"));
  const apiKey = opts.apiKeyEnv ? process.env[opts.apiKeyEnv] : undefined;
  const report = await run({ families, targets: opts.targets, threshold: opts.threshold, margin: opts.margin, apiKey, timeoutMs: opts.timeoutMs, concurrency: opts.concurrency });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) writeFileSync(opts.out, json);
  else process.stdout.write(json);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => {
    console.error(`glitch-token-id: ${error.message}`);
    process.exit(1);
  });
}
