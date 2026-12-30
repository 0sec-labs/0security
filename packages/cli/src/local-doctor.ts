// This path runs before settings, telemetry and console startup. No provider credentials or user content.
import { accessSync, constants, statSync } from "node:fs";
import { request } from "node:http";
import { availableParallelism, freemem, totalmem } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { managedPresent, setupLiteLLM, verifyLiteLLM, version } from "./managed-litellm.js";
import { cloudLabel, gatewayBase, localPlan, ollamaBase, pullModel, validPull } from "./local-model-setup.js";
import { parseArgs } from "node:util";

const runtimes = [
  { name: "Ollama", bin: "ollama", port: 11434 },
  { name: "LM Studio", bin: "lms", port: 1234 },
] as const;

function installed(name: string, bin: string): boolean {
  if (process.platform === "darwin" && statDirectory(`/Applications/${name}.app`)) return true;
  return (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).some(dir => {
    const path = join(dir, process.platform === "win32" ? bin + ".exe" : bin);
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
}

function statDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

class UsageError extends Error {}

export function loopbackBase(value: string): string {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/v1)?\/?$/.exec(value);
  if (!match || Number(match[2]) > 65535) throw new UsageError("Use http://127.0.0.1:PORT/v1 or http://[::1]:PORT/v1 without credentials.");
  return `http://${match[1] === "localhost" ? "127.0.0.1" : match[1]}:${match[2]}/v1`;
}

type ResponseData = { status: number; data: unknown };
type Read = (url: string, body?: string) => Promise<ResponseData>;

// Numeric loopback, direct socket, no proxy, redirects, retries, keys or response logging.
const readLocal: Read = (url, body) => new Promise((resolve, reject) => {
  const req = request(url, {
    method: body ? "POST" : "GET", agent: false,
    headers: body ? { "Content-Type": "application/json" } : {},
  }, res => {
    const status = res.statusCode ?? 0;
    if (status !== 200) { res.destroy(); resolve({ status, data: null }); return; }
    const chunks: Buffer[] = [];
    let bytes = 0;
    res.on("error", reject);
    res.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 512 * 1024) { res.destroy(); reject(new Error("size")); return; }
      chunks.push(chunk);
    });
    res.on("end", () => {
      try { resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
      catch { reject(new Error("format")); }
    });
  });
  const timer = setTimeout(() => req.destroy(new Error("deadline")), body ? 30000 : 2000);
  req.once("close", () => clearTimeout(timer));
  req.once("error", reject);
  req.end(body);
});

interface Check {
  endpoint: string;
  state: "runtime" | "unreachable" | "timeout" | "auth" | "invalid" | "empty" | "missing" | "listed" | "failed" | "verified";
  models: string[];
  listMs: number;
  replyMs?: number;
  outputTokens?: number;
  status?: number;
}
const safeId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_][A-Za-z0-9_./:+@-]{0,159}$/.test(id);

export async function checkLocal(endpoint: string, verify?: string, read: Read = readLocal, viaLiteLLM = false): Promise<Check> {
  const base = loopbackBase(endpoint);
  if (verify !== undefined && !safeId(verify)) throw new Error("Invalid model ID");
  const result: Check = { endpoint: base, state: "unreachable", models: [], listMs: 0 };
  const start = performance.now();
  let replyStart: number | undefined;
  try {
    const list = await read(base + "/models");
    result.listMs = Math.round(performance.now() - start);
    if (list.status !== 200) return { ...result, status: list.status, state: [401, 403].includes(list.status) ? "auth" : "invalid" };
    const rows = (list.data as { data?: unknown } | null)?.data;
    if (!Array.isArray(rows)) return { ...result, state: "invalid" };
    const ids = [...new Set(rows.map(row => row?.id).filter(safeId))];
    result.models = ids.slice(0, 100);
    if (!ids.length) return { ...result, state: rows.length ? "invalid" : "empty" };
    if (!verify) return { ...result, state: "listed" };
    if (!ids.includes(verify)) return { ...result, state: "missing" };
    if (cloudLabel(verify)) return { ...result, state: "failed" };
    replyStart = performance.now();
    const reply = viaLiteLLM ? await verifyLiteLLM(base, verify) : await read(base + "/chat/completions", JSON.stringify({
      model: verify, messages: [{ role: "user", content: "Reply with only the word OK." }], max_tokens: 8, stream: false,
    }));
    result.replyMs = Math.round(performance.now() - replyStart);
    if (reply.status !== 200) return { ...result, status: reply.status, state: [401, 403].includes(reply.status) ? "auth" : "failed" };
    const data = reply.data as { choices?: { message?: { content?: unknown } }[]; usage?: { completion_tokens?: number } } | null;
    const content = data?.choices?.[0]?.message?.content;
    const tokens = data?.usage?.completion_tokens;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) result.outputTokens = tokens;
    result.state = typeof content === "string" && content.trim() ? "verified" : "failed";
    return result;
  } catch (error) {
    const elapsed = Math.round(performance.now() - (replyStart ?? start));
    if (replyStart !== undefined) result.replyMs = elapsed;
    else result.listMs = elapsed;
    const reason = error instanceof Error ? error.message : "";
    result.state = reason === "runtime" ? "runtime" : reason === "deadline" ? "timeout" : ["size", "format"].includes(reason) ? "invalid" : replyStart !== undefined ? "failed" : "unreachable";
    return result;
  }
}

const advice: Record<Check["state"], string> = {
  runtime: "The managed Python process could not start or load LiteLLM.",
  unreachable: "Start the local server and check its port.",
  timeout: "The server timed out. Check model loading and available memory.",
  auth: "The endpoint denied access. Check the model permissions or use an endpoint that accepts local checks without a saved key.",
  invalid: "Check that the server provides an OpenAI-compatible /v1/models response.",
  empty: "Load a local model in the server first.",
  missing: "Choose a model ID from this endpoint's list.",
  listed: "Model access is unverified. Use --endpoint with --verify and a local model ID to test a reply.",
  failed: "Check local model availability and chat support. Cloud-labelled models are skipped.",
  verified: "A synthetic chat request returned a reply.",
};

export const localHelp = `Usage: 0security config doctor --local --setup [--json]
       0security config doctor --offline [--json]
       0security config doctor --local [--endpoint URL] [--verify ID] [--json]

  --local         Check hardware, installed runtimes and loopback model lists
  --offline       Inventory only. No network calls, including localhost
  --endpoint URL  One loopback HTTP server, for example http://127.0.0.1:11434/v1
  --setup         Provision managed LiteLLM with uv and Python 3.12 (ZERO_OFFLINE=1 uses only cache)
  --direct        Verify without managed LiteLLM
  --gateway       Check an existing proxy on port 4000 or --endpoint (can forward remotely)
  --guide         Suggest an installed Ollama model using disk size and RAM
  --pull ID       Preview a tagged Ollama download (name:tag)
  --confirm-download  Allow Ollama to contact its registry and store the model
  --verify ID     Send a short synthetic chat to one listed model on --endpoint
  --json          Print machine-readable results (also --format json)

A local server can forward requests. Confirm its offline settings before --verify.
Setup may download Python and packages. Model downloads require confirmation.
Verification uses a synthetic prompt and no saved credentials, files or chat history.
A gateway may route to remote models. Offline inventory never probes a gateway.`;

export async function runLocalDoctor(args: string[], command = "0security config doctor"): Promise<number> {
  const { values } = parseArgs({ args, options: {
    format: { type: "string" }, local: { type: "boolean" }, offline: { type: "boolean" }, json: { type: "boolean" },
    setup: { type: "boolean" }, direct: { type: "boolean" }, guide: { type: "boolean" }, gateway: { type: "boolean" }, pull: { type: "string" }, "confirm-download": { type: "boolean" },
    endpoint: { type: "string" }, verify: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.format !== undefined && !["json", "text"].includes(values.format)) throw new UsageError("Use --format json or --format text.");
  if (values.help) { console.log(localHelp.replaceAll("0security config doctor", command)); return 0; }
  if (!values.local && !values.offline) throw new UsageError("Choose --local or --offline.");
  if (values.offline && (values.endpoint !== undefined || values.verify !== undefined)) throw new UsageError("--offline checks hardware only. Remove --endpoint and --verify.");
  if (values.verify !== undefined && (!values.endpoint || !safeId(values.verify))) throw new UsageError("--verify needs a model ID and an explicit --endpoint such as http://127.0.0.1:11434/v1.");
  const download = values.pull !== undefined;
  const confirmed = values["confirm-download"] === true;
  const offlineEnv = /^(1|true|yes|on)$/i.test(process.env["ZERO_OFFLINE"]?.trim() ?? "");
  const json = values.json || values.format === "json";
  if (values.setup) {
    if (values.offline || values.gateway || values.direct || values.guide || download || confirmed || values.verify !== undefined || values.endpoint !== undefined) throw new UsageError("Run --local --setup separately from inventory, discovery, verification and downloads.");
    const setup = await setupLiteLLM(offlineEnv);
    if (json) console.log(JSON.stringify(setup));
    else console.log(`LiteLLM ${setup.version} · ${setup.state}. ${setup.next}`);
    return setup.ok ? 0 : 1;
  }
  if (values.direct && (!values.verify || values.gateway)) throw new UsageError("Use --direct with --verify and --endpoint. Remove --gateway.");
  const managed = Boolean(values.verify && !values.direct && !values.gateway);
  if (confirmed && !download) throw new UsageError("--confirm-download requires --pull NAME:TAG.");
  if ((values.guide || download) && (values.offline || values.gateway || values.endpoint !== undefined || values.verify !== undefined)) throw new UsageError("Use --local --guide or --local --pull on its own with the default Ollama server.");
  if (download && (!validPull(values.pull!) || offlineEnv || values.guide)) throw new UsageError("Use --local --pull NAME:TAG with a local model. Downloads are disabled while ZERO_OFFLINE is set.");
  if (values.gateway && (values.offline || offlineEnv)) throw new UsageError("Gateway checks require --local without --offline or ZERO_OFFLINE.");
  const endpoints = values.offline ? [] : values.endpoint !== undefined ? [loopbackBase(values.endpoint)] : values.gateway ? [gatewayBase] : values.guide || download ? [ollamaBase] : runtimes.map(r => `http://127.0.0.1:${r.port}/v1`);
  const hardware = { arch: process.arch, cpus: availableParallelism(), ramMiB: Math.floor(totalmem() / 1048576), freeMiB: Math.floor(freemem() / 1048576) };
  const tools = runtimes.map(r => ({ name: r.name, detected: installed(r.name, r.bin) }));
  const gateway = { name: "LiteLLM", version, managed: managedPresent(), default: true, proxyCliDetected: installed("LiteLLM", "litellm") };
  if (managed && !gateway.managed) {
    const next = `Run ${command} --local --setup to install managed LiteLLM, or add --direct to verify directly.`;
    if (json) console.log(JSON.stringify({ ok: false, gateway, next, checks: [] }));
    else console.log(next);
    return 1;
  }
  const checks = await Promise.all(endpoints.map(async endpoint => {
    const result = await checkLocal(endpoint, values.verify, readLocal, managed);
    const route = !values.verify ? "discovery" : managed ? "litellm" : values.gateway ? "proxy" : "direct";
    const next = result.state === "runtime"
      ? `${advice.runtime} Run ${command} --local --setup to check the environment.`
      : advice[result.state];
    return { ...result, route, next };
  }));
  const first = checks[0];
  const available = first && ["listed", "empty"].includes(first.state);
  let plan = null;
  if (values.guide && available) {
    const tags = await readLocal("http://127.0.0.1:11434/api/tags").catch(() => null);
    plan = localPlan(tags?.data, first.models, hardware.ramMiB);
  }
  let pull = null;
  if (values.pull !== undefined) {
    const id = values.pull;
    const state = available ? await pullModel(id, first.models, confirmed, offlineEnv) : "unavailable";
    const next = state === "pending" ? `Ollama will contact its registry and may store several GB. To approve, run ${command} --local --pull ${id} --confirm-download`
      : state === "failed" ? "Check the Ollama CLI, model tag, disk space and registry access."
      : state === "unavailable" ? "Start Ollama before requesting a download."
      : `Run ${command} --local --guide to check installed models.`;
    pull = { id, state, next };
  }
  const ok = pull ? ["pending", "downloaded", "installed"].includes(pull.state) : values.guide ? Boolean(plan?.suggested) : Boolean(values.offline) || checks.some(check => check.state === "listed" || check.state === "verified");
  if (json) console.log(JSON.stringify({ ok, mode: values.offline ? "inventory" : "loopback", node: process.versions.node, hardware, tools, gateway, checks, ...(values.guide ? { plan } : {}), ...(pull ? { pull } : {}) }, null, 2));
  else {
    console.log(`Node ${process.versions.node} · ${hardware.arch} · ${hardware.cpus} logical CPUs · ${hardware.freeMiB} of ${hardware.ramMiB} MiB free`);
    for (const tool of tools) console.log(`${tool.name}  ${tool.detected ? "detected" : "not detected"}`);
    console.log(`LiteLLM ${version} · default for verification · ${gateway.managed ? "environment present" : "setup needed"}`);
    if (!gateway.managed) console.log(`${command} --local --setup`);
    if (values.verify) console.log(`Verification route · ${managed ? "managed LiteLLM" : values.gateway ? "existing proxy" : "direct"}`);
    if (values.gateway) console.log("Gateway routes can be remote. A listing does not establish offline inference.");
    if (values.offline) console.log("Inventory only. No server contacted or model verified.");
    for (const check of checks) {
      console.log(`\n${check.endpoint}  ${check.state} · list ${check.listMs} ms${check.replyMs === undefined ? "" : ` · ${managed ? "startup and reply" : "reply"} ${check.replyMs} ms`}`);
      for (const id of check.models) console.log(`  ${id}`);
      if (!pull && !plan?.suggested) console.log(check.next);
    }
    if (values.guide) {
      const choice = plan?.suggested;
      if (choice) {
        console.log(`Try ${choice.model} first (${choice.sizeMiB} MiB on disk). Disk size is a rough guide. Memory needs vary with context.`);
        console.log(`${command} --local --endpoint ${ollamaBase} --verify ${choice.model}`);
      } else console.log("No suitable local model confirmed. Check Ollama or preview a download with --local --pull NAME:TAG.");
    }
    if (pull) console.log(`${pull.id}  ${pull.state} · ${pull.next}`);
  }
  return ok ? 0 : 1;
}

/** Never echo rejected arguments (they may contain a credential). */
export async function localDoctorMain(args: string[], command = "0security config doctor"): Promise<number> {
  try { return await runLocalDoctor(args, command); }
  catch (cause) {
    const parseError = cause instanceof Error && "code" in cause && String(cause.code).startsWith("ERR_PARSE_ARGS_");
    const usage = cause instanceof UsageError || parseError;
    const error = cause instanceof UsageError ? cause.message
      : parseError ? "Check the option names and required values. See --local --help."
      : "The local check could not finish. Check runtime availability and local file permissions.";
    if (args.includes("--json") || args.includes("--format=json") || args.some((arg, i) => arg === "--format" && args[i + 1] === "json")) console.log(JSON.stringify({ ok: false, error }));
    else console.error(error);
    return usage ? 2 : 1;
  }
}
