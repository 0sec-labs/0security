import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Release-artifact smoke for every model route the pi-ai runtime serves. One `-p` call per route runs through the
// BUILT artifact (standalone binary, `node dist/0.js`, or the image's /app/dist/0.js) with placeholder credentials and
// the route's base-URL variable pointing at a local stub that records requests. Azure completes a synthetic reply.
// The other cases prove that the artifact loaded the provider module and sent the expected wire request before
// the stub rejected its credentials. Bedrock uses an import no bundler
// follows, and v0.48.x shipped without it (issue #1080: "Cannot find module bedrock-converse-stream").
// No network, no AWS account, no real credentials.
//
// Usage: node scripts/smoke-provider-routes.mjs <CLI JavaScript entry or standalone binary> [--only <case>[,<case>]]
const args = process.argv.slice(2);
const entry = args[0];
if (!entry) throw new Error("Usage: node scripts/smoke-provider-routes.mjs <CLI JavaScript entry or standalone binary> [--only <case>[,<case>]]");
const onlyIndex = args.indexOf("--only");
const only = onlyIndex >= 0 ? new Set((args[onlyIndex + 1] ?? "").split(",").filter(Boolean)) : undefined;
const cli = realpathSync(resolve(entry));
const command = cli.endsWith(".js") ? process.execPath : cli;
const prefix = cli.endsWith(".js") ? [cli] : [];
const azureKey = "placeholder-azure-key";
const azureReply = "synthetic Azure reply completed";

function azureSuccess(res, wire) {
  if (wire === "chat_completions") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "fixture-chat", choices: [{ index: 0, message: { role: "assistant", content: azureReply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 5 },
    }));
    return;
  }
  const part = { type: "output_text", text: azureReply, annotations: [] };
  const item = { type: "message", id: "fixture-message", role: "assistant", status: "completed", content: [part] };
  const events = [
    { type: "response.created", response: { id: "fixture-response", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: "" } },
    { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: azureReply },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: {
      id: "fixture-response", status: "completed", output: [item], usage: { input_tokens: 12, output_tokens: 5 },
    } },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
}
const bedrockModel = "global.anthropic.claude-sonnet-4-5-20250929-v1:0";

// api = the pi-ai api module the route loads; path = the request that proves the route got that far.
const cases = [
  {
    name: "bedrock", api: "bedrock-converse-stream", path: /^\/model\/[^/]+\/converse(?:-stream)?$/, status: 403,
    env: base => ({
      ZERO_SELECTED_PROVIDER: "bedrock", ZERO_MODEL: bedrockModel, AWS_REGION: "eu-central-1", BEDROCK_BASE_URL: base,
      AWS_MAX_ATTEMPTS: "1",
      AWS_ACCESS_KEY_ID: "AKIAPLACEHOLDERPLACEHOLDER", AWS_SECRET_ACCESS_KEY: "placeholderplaceholderplaceholderplaceholder",
    }),
    secrets: ["AKIAPLACEHOLDERPLACEHOLDER", "placeholderplaceholderplaceholderplaceholder"],
  },
  {
    name: "anthropic", api: "anthropic-messages", path: /^\/v1\/messages$/, status: 401,
    env: base => ({ ZERO_SELECTED_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-placeholder-placeholder", ANTHROPIC_BASE_URL: base, ZERO_MODEL: "claude-sonnet-4-6" }),
  },
  {
    name: "openai-completions", api: "openai-completions", path: /^\/v1\/chat\/completions$/, status: 401,
    env: base => ({ ZERO_SELECTED_PROVIDER: "openai", OPENAI_API_KEY: "sk-placeholder-placeholder", OPENAI_BASE_URL: `${base}/v1`, OPENAI_WIRE_API: "chat_completions", ZERO_MODEL: "placeholder-model" }),
  },
  {
    name: "openai-responses", api: "openai-responses", path: /^\/v1\/responses$/, status: 401,
    env: base => ({ ZERO_SELECTED_PROVIDER: "openai", OPENAI_API_KEY: "sk-placeholder-placeholder", OPENAI_BASE_URL: `${base}/v1`, OPENAI_WIRE_API: "responses", ZERO_MODEL: "placeholder-model" }),
  },
  ...[
    { name: "azure-completions", api: "openai-completions", wire: "chat_completions", path: /^\/openai\/v1\/chat\/completions$/ },
    { name: "azure-responses", api: "openai-responses", wire: "responses", path: /^\/openai\/v1\/responses$/ },
  ].map(({ name, api, wire, path }) => ({
    name, api, path, status: 401, reply: res => azureSuccess(res, wire),
    env: base => ({
      ZERO_SELECTED_PROVIDER: "azure", ZERO_MODEL: "placeholder-deployment", AZURE_OPENAI_AUTH: "api-key",
      AZURE_OPENAI_API_KEY: azureKey, AZURE_OPENAI_BASE_URL: `${base}/openai/v1`, AZURE_OPENAI_WIRE_API: wire,
    }),
    checkHeaders: headers => headers["api-key"] === azureKey && headers.authorization === undefined,
    secrets: [azureKey],
  })),
  {
    name: "azure-missing-deployment", status: 401,
    expectedRefusal: /AZURE_OPENAI_MODEL|Choose an Azure deployment model/i,
    env: base => ({
      ZERO_SELECTED_PROVIDER: "azure", AZURE_OPENAI_AUTH: "api-key",
      AZURE_OPENAI_API_KEY: azureKey, AZURE_OPENAI_BASE_URL: `${base}/openai/v1`,
    }),
    secrets: [azureKey],
  },
  {
    name: "azure-entra-invalid-endpoint", status: 401,
    expectedRefusal: /Entra ID sign-in.*only to an Azure OpenAI endpoint/i,
    env: base => ({
      ZERO_SELECTED_PROVIDER: "azure", ZERO_MODEL: "placeholder-deployment", AZURE_OPENAI_AUTH: "entra",
      AZURE_OPENAI_API_KEY: azureKey, AZURE_OPENAI_BASE_URL: `${base}/openai/v1`,
    }),
    secrets: [azureKey],
  },
  {
    name: "google", api: "google-generative-ai", path: /^\/v1beta\/models\/[^/]+:streamGenerateContent$/, status: 401,
    env: base => ({ ZERO_SELECTED_PROVIDER: "google", GEMINI_API_KEY: "placeholder-gemini-key", GOOGLE_GEMINI_BASE_URL: `${base}/v1beta`, ZERO_MODEL: "gemini-2.5-pro" }),
  },
].filter(item => !only || only.has(item.name));
assert.ok(cases.length > 0, `no smoke case matches --only ${[...(only ?? [])].join(",")}`);

// Keep what a process needs to start (PATH, SystemRoot on Windows) but drop every provider, AWS and ZERO_* variable, so
// no real credential or setting from the machine running the smoke can reach the artifact.
const AMBIENT_PROVIDER_VARS = /^(?:AWS_|BEDROCK_|ZERO_|ANTHROPIC_|OPENAI_|OPENROUTER_|GEMINI_|GOOGLE_|AZURE_|DEEPSEEK_|XAI_|QWEN_|KIMI_|Z_AI_|OPENCODE_|TOGETHER_|GMI_|AIAPI_NETWORK_|VOIGHT_|CODEX_|CLAUDE_)/i;
const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !AMBIENT_PROVIDER_VARS.test(key)));
const strip = text => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
const failures = [];

for (const item of cases) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const authMatches = item.checkHeaders?.(req.headers);
      const path = new URL(req.url ?? "/", "http://stub.invalid").pathname;
      requests.push({ method: req.method, path, authMatches });
      if (item.reply && authMatches && req.method === "POST" && item.path.test(path)) {
        item.reply(res);
        return;
      }
      res.writeHead(item.status, { "content-type": "application/json", "x-amzn-errortype": "UnrecognizedClientException" });
      res.end(JSON.stringify({ message: "The security token included in the request is invalid.", error: { message: "invalid api key", type: "authentication_error" } }));
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const root = mkdtempSync(join(tmpdir(), `0-route-smoke-${item.name}-`));
  const home = join(root, "home");
  const project = join(root, "project");
  for (const dir of [home, project, join(home, ".0")]) mkdirSync(dir, { recursive: true });
  const env = {
    ...ambient, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
    ZERO_CODEX_AUTH_JSON_PATH: join(home, "no-auth.json"), DO_NOT_TRACK: "1", CI: "1", NO_COLOR: "1", TERM: "dumb",
    ZERO_LLM_FALLBACK: "",
    // Never read real AWS credentials, profiles or instance metadata.
    AWS_EC2_METADATA_DISABLED: "true", AWS_SHARED_CREDENTIALS_FILE: join(home, "none"), AWS_CONFIG_FILE: join(home, "none"),
    ...item.env(base),
  };
  const { output, stdout, exitCode } = await new Promise((done, fail) => {
    const child = spawn(command, [...prefix, "-p", "Reply with the single word ready"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    let stdout = "";
    child.stdout.on("data", c => { stdout += c; text += c; });
    child.stderr.on("data", c => { text += c; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`${item.name} route smoke timed out after 90s\n${strip(text)}`)); }, 90_000);
    child.on("error", fail);
    child.on("close", exitCode => { clearTimeout(timer); done({ output: strip(text), stdout: strip(stdout), exitCode }); });
  });
  await new Promise(done => server.close(done));
  rmSync(root, { recursive: true, force: true });

  const hit = requests.find(r => r.method === "POST" && item.path?.test(r.path));
  if (/Cannot find module|ResolveMessage|ERR_MODULE_NOT_FOUND/.test(output)) {
    failures.push(`${item.name} (${item.api}): the artifact could not load the provider module\n${output}`);
  } else if ((item.secrets ?? []).some(secret => output.includes(secret))) {
    failures.push(`${item.name}: a placeholder credential was printed`);
  } else if (item.expectedRefusal) {
    if (exitCode !== 2 || requests.length !== 0 || !item.expectedRefusal.test(output)) {
      failures.push(`${item.name}: expected a configuration error before dispatch (exit ${exitCode}, saw ${JSON.stringify(requests)})\n${output}`);
    } else {
      console.log(`route smoke ok: ${item.name} refused before dispatch`);
    }
  } else if (!hit) {
    failures.push(`${item.name} (${item.api}): no ${item.path} request reached the stub (saw ${JSON.stringify(requests)})\n${output}`);
  } else if (hit.authMatches === false) {
    failures.push(`${item.name}: expected an api-key header and no bearer authorization`);
  } else if (item.reply && (exitCode !== 0 || !stdout.includes(azureReply))) {
    failures.push(`${item.name}: the packaged CLI did not print the synthetic reply (exit ${exitCode})\n${output}`);
  } else {
    console.log(`route smoke ok: ${item.name} (${item.api}) sent POST ${hit.path} to the stub`);
  }
}
assert.equal(failures.length, 0, `provider route smoke failed for ${cli}:\n\n${failures.join("\n\n")}`);
console.log(`provider route smoke passed (${cases.map(item => item.name).join(", ")}) via ${cli}`);
