#!/usr/bin/env node
// Offline runtime e2e: drives the BUILT CLI (dist/0.js) against fake provider
// servers on 127.0.0.1 (see fake-providers.mjs). Per route it checks five scenarios:
//   text+tool  one tool round trip (2nd request carries the tool result), final text, usage
//   retry-429  a 429 (retry-after: 0) is retried, the turn then succeeds
//   retry-503  a 503 is retried, the turn then succeeds
//   auth-401   a 401 is surfaced as an error exit with NO retry (exactly one request)
//   abort      a request that hangs forever; SIGTERM must end the CLI promptly
// The CLI entry is headless `0 -p "<prompt>"`: one real agent turn with the built-in tools
// (`bash` is used for the round trip); only the final answer goes to stdout (~1s per run).
//
// Usage (after `pnpm build`):
//   node scripts/runtime-e2e/run-runtime-e2e.mjs                       # all routes, all scenarios
//   node scripts/runtime-e2e/run-runtime-e2e.mjs --route anthropic,xai # subset (ids from ROUTES)
//   node scripts/runtime-e2e/run-runtime-e2e.mjs --scenario text-tool  # subset of scenarios
//   node scripts/runtime-e2e/run-runtime-e2e.mjs -v                    # print CLI output of failures
//   RUNTIME_E2E_CLI="node /path/0.js" ...                              # override the CLI command
// Exit code 1 if any non-`skip` row fails. Add a route by appending a row to ROUTES.
//
// Route row: { id, wire, model, provider, env(origin) , redirect?, setup?(ctx), skip?, notes? }
//   wire      fake-providers wire name (anthropic|openaiChat|openaiResponses|azure|codex|google)
//   provider  value for ZERO_SELECTED_PROVIDER (pins the provider)
//   env       provider env vars; `origin` is the fake's http://127.0.0.1:PORT
//   redirect  hosts hardcoded in the CLI -> fake origin (via redirect-fetch.mjs preload)
//   extraCheck(r) -> string[] of extra errors for a finished run
//   setup     async (ctx:{home, origin, fake, env}) => void  to write auth files etc.
//   skip      string reason: row is reported as SKIP and does not fail the run

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeProviders, toolCall, reply, status, hang } from "./fake-providers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const KEY = "e2e-fake-key";

// ---- routes (data table) -----------------------------------------------------
const k = (name) => (origin) => ({ [`${name}_API_KEY`]: KEY, [`${name}_BASE_URL`]: origin });
export const ROUTES = [
  { id: "anthropic", wire: "anthropic", provider: "anthropic", model: "claude-sonnet-4-6", env: (o) => ({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: o }) },
  { id: "openai-chat", wire: "openaiChat", provider: "openai", model: "gpt-5.5", env: (o) => ({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: `${o}/v1`, OPENAI_WIRE_API: "chat_completions" }) },
  { id: "openai-responses", wire: "openaiResponses", provider: "openai", model: "gpt-5.5", env: (o) => ({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: `${o}/v1`, OPENAI_WIRE_API: "responses" }) },
  { id: "openrouter", wire: "openaiChat", provider: "openrouter", model: "openrouter/fake-model", env: (o) => ({ OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: `${o}/api/v1`, OPENROUTER_WIRE_API: "chat_completions" }), notes: "OPENROUTER_BASE_URL is not read by provider-detect (always openrouter.ai); redirect used", redirect: (o) => ({ "openrouter.ai": o }) },
  // provider-detect says wireApi "responses" for deepseek, but the runtime posts /chat/completions today.
  { id: "deepseek", wire: "openaiChat", provider: "deepseek", model: "deepseek-flash", env: k("DEEPSEEK") },
  { id: "xai-chat", wire: "openaiChat", provider: "xai", model: "grok-4.7", env: (o) => ({ XAI_API_KEY: KEY, XAI_BASE_URL: `${o}/v1`, XAI_WIRE_API: "chat_completions" }) },
  // No KIMI_BASE_URL: exercises the DEFAULT base (https://api.kimi.com/coding) via the redirect preload and pins the exact path.
  {
    id: "kimi", wire: "anthropic", provider: "kimi", model: "k3", env: () => ({ KIMI_API_KEY: KEY }),
    redirect: (o) => ({ "api.kimi.com": o }),
    notes: "default base URL; api.kimi.com redirected to the fake, path asserted",
    extraCheck: (r) => {
      const bad = r.wire.requests.filter((q) => q.method === "POST" && q.path !== "/coding/v1/messages").map((q) => q.path);
      return bad.length > 0 || !r.wire.requests.some((q) => q.path === "/coding/v1/messages") ? [`kimi must POST /coding/v1/messages, saw ${[...new Set(r.wire.requests.map((q) => q.path))].join(", ")}`] : [];
    },
  },
  { id: "z-ai", wire: "anthropic", provider: "z-ai", model: "glm-5.3", env: (o) => ({ Z_AI_API_KEY: KEY, Z_AI_BASE_URL: o }) },
  { id: "qwen", wire: "openaiChat", provider: "qwen", model: "qwen3.8-max", env: (o) => ({ QWEN_API_KEY: KEY, QWEN_BASE_URL: `${o}/compatible-mode/v1` }) },
  { id: "together", wire: "openaiChat", provider: "together", model: "together/openai/gpt-oss-120b", env: (o) => ({ TOGETHER_API_KEY: KEY, TOGETHER_BASE_URL: `${o}/v1` }) },
  { id: "opencode-responses", wire: "openaiResponses", provider: "opencode", model: "opencode/muse-spark-1.3-contributor-free", env: (o) => ({ OPENCODE_API_KEY: KEY, OPENCODE_BASE_URL: `${o}/zen/v1` }) },
  { id: "opencode-chat", wire: "openaiChat", provider: "opencode", model: "opencode/glm-5", env: (o) => ({ OPENCODE_API_KEY: KEY, OPENCODE_BASE_URL: `${o}/zen/v1` }) },
  { id: "opencode-messages", wire: "anthropic", provider: "opencode", model: "opencode/claude-sonnet-4-6", env: (o) => ({ OPENCODE_API_KEY: KEY, OPENCODE_BASE_URL: `${o}/zen/v1` }) },
  { id: "opencode-gemini", wire: "google", provider: "opencode", model: "opencode/gemini-3-pro", env: (o) => ({ OPENCODE_API_KEY: KEY, OPENCODE_BASE_URL: `${o}/zen/v1` }) },
  { id: "azure-responses", wire: "azure", provider: "azure", model: "gpt-5.5", env: (o) => ({ AZURE_OPENAI_API_KEY: KEY, AZURE_OPENAI_BASE_URL: `${o}/openai/v1`, AZURE_OPENAI_WIRE_API: "responses" }) },
  { id: "azure-chat", wire: "azure", provider: "azure", model: "gpt-5.5", env: (o) => ({ AZURE_OPENAI_API_KEY: KEY, AZURE_OPENAI_BASE_URL: `${o}/openai/v1`, AZURE_OPENAI_WIRE_API: "chat_completions" }) },
  {
    id: "chatgpt-codex", wire: "codex", provider: "chatgpt-codex", model: "gpt-5.5",
    env: () => ({ ZERO_CHATGPT_ACCESS_TOKEN: "e2e-codex-access", ZERO_CHATGPT_ACCOUNT_ID: "acct-e2e" }),
    redirect: (o) => ({ "chatgpt.com": o, "auth.openai.com": o }),
    notes: "endpoint hardcoded in the CLI; reached via the redirect-fetch preload",
  },
  {
    id: "chatgpt-codex-refresh", wire: "codex", provider: "chatgpt-codex", model: "gpt-5.5",
    env: () => ({ ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "e2e-refresh-0", ZERO_CHATGPT_ACCOUNT_ID: "acct-e2e" }),
    redirect: (o) => ({ "chatgpt.com": o, "auth.openai.com": o }),
    extraCheck: (r) => (r.name === "text-tool" && r.wire.oauthTokens[0] !== "e2e-refresh-0" ? ["OAuth refresh endpoint was not called with the refresh token"] : []),
  },
  // Later rows: azure-key, azure-entra, chatgpt-plan, transports ...
];

// ---- scenarios ---------------------------------------------------------------
const TOOL_CMD = "echo E2E_$((40+2))"; // output E2E_42 differs from the command text
const TOOL = () => toolCall("bash", { command: TOOL_CMD }, { id: "call_e2e_1" });
const FINAL = "E2E_FINAL_TEXT";
const happyScript = () => [TOOL(), reply(FINAL)];

const SCENARIOS = {
  "text-tool": { script: happyScript, expectExit: 0, check: checkRoundTrip },
  "retry-429": { script: () => [status(429, { retryAfter: 0 }), ...happyScript()], expectExit: 0, check: (r) => checkRoundTrip(r, 1) },
  "retry-503": { script: () => [status(503, { retryAfter: 0 }), ...happyScript()], expectExit: 0, check: (r) => checkRoundTrip(r, 1) },
  "auth-401": { script: () => [status(401, { times: 20 })], check: checkAuth },
  abort: { script: () => [{ ...hang(), times: 20 }], abort: true, check: checkAbort },
};

function checkRoundTrip(r, extraFailed = 0) {
  const errs = [];
  const reqs = r.wire.modelRequests;
  const ok = reqs.filter((q) => q.behavior !== "status");
  if (r.timedOut) errs.push("CLI timed out");
  if (r.code !== 0) errs.push(`exit ${r.code} (signal ${r.signal})`);
  if (reqs.length - ok.length !== extraFailed) errs.push(`expected ${extraFailed} failed attempt(s), saw ${reqs.length - ok.length}`);
  if (ok.length < 2) { errs.push(`expected >=2 successful model requests, saw ${ok.length}`); return errs; }
  if (ok[0].hasToolResult) errs.push("first request already carried a tool result");
  if (!ok[1].hasToolResult) errs.push("second request has no tool result");
  if (!ok[1].rawBody.includes("E2E_42")) errs.push("tool output E2E_42 missing from second request");
  if (!ok.some((q) => q.stream)) r.notes.push("non-streaming wire used");
  const out = r.stdout + r.stderr;
  if (!r.stdout.includes(FINAL)) errs.push("final text not on stdout");
  r.notes.push(/\b(tokens?|cost)\b/i.test(out) ? "usage line printed" : "no usage/cost in -p output");
  return errs;
}
function checkAuth(r) {
  const errs = [];
  const n = r.wire.modelRequests.length;
  if (r.timedOut) errs.push("CLI timed out");
  if (n !== 1) errs.push(`expected exactly 1 request (no retry on 401), saw ${n}`);
  if (r.code === 0) errs.push("exit 0 on 401");
  if (!/401|auth|unauthori|credential|api key|rejected/i.test(r.stdout + r.stderr)) errs.push("no clear auth error in output");
  return errs;
}
function checkAbort(r) {
  const errs = [];
  if (!r.sawRequest || !r.wire.requests.some((q) => q.behavior === "hang")) errs.push("CLI never reached the hanging fake");
  if (r.timedOut) errs.push("CLI did not exit within 10s of SIGTERM (hang)");
  else if (r.exitMs > 5000) r.notes.push(`slow exit after SIGTERM (${r.exitMs}ms)`);
  return errs;
}

// ---- CLI driver --------------------------------------------------------------
const cliCmd = (process.env.RUNTIME_E2E_CLI ?? `node ${join(repo, "dist/0.js")}`).split(/\s+/);

async function runOne(route, name) {
  const sc = SCENARIOS[name];
  const base = await mkdtemp(join(tmpdir(), `rte2e-${route.id}-${name}-`));
  const fake = await startFakeProviders({ only: [route.wire] });
  const wire = fake.wires[route.wire];
  const r = { route, name, wire, stdout: "", stderr: "", notes: [], code: null, signal: null, timedOut: false, sawRequest: false, exitMs: 0 };
  try {
    wire.push(...sc.script());
    const home = join(base, "home");
    await mkdir(home, { recursive: true });
    const origin = wire.url;
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, USERPROFILE: home, TMPDIR: base,
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
      CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), ZERO_CODEX_AUTH_JSON_PATH: join(home, "no-auth.json"),
      CI: "1", NO_COLOR: "1", TERM: "dumb", DO_NOT_TRACK: "1", ZERO_TELEMETRY: "0", ZERO_NO_UPDATE_CHECK: "1", NO_UPDATE_NOTIFIER: "1", ZERO_DISABLE_UPDATE_CHECK: "1",
      ZERO_FEATURE_WEB_RECON: "0",
      ZERO_SELECTED_PROVIDER: route.provider, ZERO_MODEL: route.model,
      ...route.env(origin),
    };
    if (route.redirect) {
      env.E2E_REDIRECT = JSON.stringify(route.redirect(origin));
      env.NODE_OPTIONS = `--import ${join(here, "redirect-fetch.mjs")}`;
    }
    if (route.setup) await route.setup({ home, origin, fake, env });
    const args = [...cliCmd.slice(1), "-p", "Run the bash tool once to compute the answer, then reply with the final text."];
    const child = spawn(cliCmd[0], args, { cwd: home, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
    child.stdout.on("data", (c) => { r.stdout += c; });
    child.stderr.on("data", (c) => { r.stderr += c; });
    const closed = new Promise((res) => child.on("close", (code, signal) => res([code, signal])));
    const overall = setTimeout(() => { r.timedOut = true; killGroup("SIGKILL"); }, 45_000);
    if (sc.abort) {
      r.sawRequest = await wire.waitFor((rs) => rs.some((q) => q.behavior === "hang"), 20_000);
      const t0 = Date.now();
      killGroup("SIGTERM");
      const hard = setTimeout(() => { r.timedOut = true; killGroup("SIGKILL"); }, 10_000);
      [r.code, r.signal] = await closed;
      clearTimeout(hard);
      r.exitMs = Date.now() - t0;
    } else {
      [r.code, r.signal] = await closed;
    }
    clearTimeout(overall);
    killGroup("SIGKILL");
    await new Promise((x) => setTimeout(x, 50));
    if (sc.abort && r.sawRequest && !(await wire.waitFor((rs) => rs.some((q) => q.aborted), 1000))) r.notes.push("fake never saw the socket close");
    r.errors = [...sc.check(r), ...(route.extraCheck?.(r) ?? [])];
    if ((r.stdout + r.stderr).includes(KEY)) r.errors.push("credential leaked into CLI output");
  } catch (e) {
    r.errors = [`harness error: ${e.stack ?? e}`];
  } finally {
    await fake.close();
    await rm(base, { recursive: true, force: true });
  }
  return r;
}

// ---- main --------------------------------------------------------------------
function arg(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1]?.split(",") : undefined; }

async function main() {
  if (!existsSync(cliCmd[1] ?? "") && !process.env.RUNTIME_E2E_CLI) { console.error("dist/0.js missing: run `pnpm build` first"); process.exit(2); }
  const only = arg("--route");
  const scenarios = arg("--scenario") ?? Object.keys(SCENARIOS);
  const verbose = process.argv.includes("-v") || process.argv.includes("--verbose");
  const routes = ROUTES.filter((x) => !only || only.includes(x.id));
  const jobs = routes.flatMap((route) => scenarios.map((s) => ({ route, s })));
  const results = [];
  let next = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (next < jobs.length) {
      const { route, s } = jobs[next++];
      if (route.skip) { results.push({ route, name: s, skipped: route.skip, errors: [], notes: [] }); continue; }
      const r = await runOne(route, s);
      results.push(r);
      console.log(`${r.errors.length ? "FAIL" : "ok  "} ${route.id} / ${s}${r.errors.length ? `: ${r.errors.join("; ")}` : ""}`);
      if (r.errors.length && verbose) console.log(`--- stdout/stderr (${route.id}/${s}) ---\n${(r.stdout + r.stderr).slice(-3000)}\n--- requests ---\n${r.wire.requests.map((q) => `${q.method} ${q.url} ${q.behavior}`).join("\n")}`);
    }
  };
  await Promise.all(Array.from({ length: Number(process.env.RUNTIME_E2E_CONCURRENCY ?? 6) }, worker));
  console.log(`\nroute / scenario matrix (${Math.round((Date.now() - t0) / 1000)}s)`);
  let failed = 0;
  for (const route of routes) {
    const cells = scenarios.map((s) => {
      const r = results.find((x) => x.route === route && x.name === s);
      if (!r) return `${s}:-`;
      if (r.skipped) return `${s}:SKIP`;
      if (r.errors.length) { failed++; return `${s}:FAIL`; }
      return `${s}:ok`;
    });
    console.log(`${route.id.padEnd(20)} ${cells.join("  ")}`);
  }
  const notes = [...new Set(results.flatMap((r) => (r.notes ?? []).map((n) => `${r.route.id}: ${n}`)))];
  if (notes.length && verbose) console.log(`\nnotes:\n${notes.join("\n")}`);
  console.log(failed ? `\n${failed} failing cell(s)` : "\nall passed");
  process.exit(failed ? 1 : 0);
}

main();
