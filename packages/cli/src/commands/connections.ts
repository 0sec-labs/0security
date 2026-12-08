// `0 models connect` — model provider credentials, the same actions as the web Connections page.
// Keys are never accepted as an argument: use --key-env <VAR> or --stdin.
import type { Command } from "commander";
import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN, bedrockSetupLines, isBedrockProviderId } from "../state/bedrock-connection.js";
import { exitWhenDone, UsageError, expectOk, printJson, readSecret, renderTable, runConsoleCommand, type ConsoleCommandDeps, type JsonOption } from "./console-support.js";

interface ProviderRow { id: string; label: string; configured: boolean; source: string | null; diagnostics: { valid: boolean; reason: string | null }; accounts?: { accountId: string; active: boolean; label?: string }[] }

export function runConnectionsList(options: JsonOption, deps: ConsoleCommandDeps = {}) {
  return runConsoleCommand(options, deps, async (client, io) => {
    const data = expectOk(await client.request("GET", "/api/console/providers"));
    const providers = data.providers as ProviderRow[];
    if (options.json) return printJson(io, { providers, preference: data.preference ?? null });
    io.out(renderTable(["PROVIDER", "NAME", "STATUS", "ACCOUNTS"], providers.map(p => [
      p.id, p.label, p.diagnostics.valid ? "ready" : p.id === "bedrock" && p.diagnostics.reason === "missing_key" ? "no AWS credentials seen (run: 0security models connect bedrock)" : p.diagnostics.reason ?? "not connected",
      (p.accounts ?? []).map(a => `${a.label ?? a.accountId}${a.active ? "*" : ""}`).join(", ") || "-",
    ])));
  });
}

export interface ConnectionsAddOptions extends JsonOption { keyEnv?: string; stdin?: boolean; accountId?: string; baseUrl?: string; model?: string; region?: string; profile?: string }

type ConsoleStep = Parameters<typeof runConsoleCommand>[2];
type StepClient = Parameters<ConsoleStep>[0];
type StepIo = Parameters<ConsoleStep>[1];
interface BedrockConfiguration { region?: string; model?: string; profile?: string; credentialSources?: string[]; selected?: boolean }

/** Bedrock has no API key: validate offline, save only region/profile/model/endpoint, then say what is and is not set up. */
async function connectBedrock(options: ConnectionsAddOptions, deps: ConsoleCommandDeps, client: StepClient, io: StepIo): Promise<void> {
  if (options.keyEnv || options.stdin) {
    throw new UsageError("Amazon Bedrock takes no API key, so --key-env and --stdin do not apply. It uses the AWS credential chain on this host. Run: 0security models connect bedrock --region <aws-region> [--profile <name>]");
  }
  if (options.region !== undefined && !AWS_REGION_PATTERN.test(options.region)) throw new UsageError(`"${options.region}" is not an AWS region such as eu-central-1 or us-east-1.`);
  if (options.profile !== undefined && !AWS_PROFILE_PATTERN.test(options.profile)) throw new UsageError("--profile takes an AWS profile name (letters, digits, dot, dash, underscore), never a key or secret.");
  const configure = { ...(options.region ? { region: options.region } : {}), ...(options.profile ? { profile: options.profile } : {}), ...(options.model ? { model: options.model } : {}), ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}) };
  const data = Object.keys(configure).length
    ? expectOk(await client.request("POST", "/api/console/connections", { providerId: "bedrock", action: "configure", ...configure }))
    : expectOk(await client.request("GET", "/api/console/providers"));
  const row = (data.providers as (ProviderRow & { configuration?: BedrockConfiguration })[]).find(p => p.id === "bedrock");
  const config = row?.configuration ?? {};
  const env = deps.env ?? process.env;
  const selected = Boolean(config.selected) || env.ZERO_SELECTED_PROVIDER === "bedrock";
  if (options.json) return printJson(io, { ok: true, provider: "bedrock", saved: configure, region: config.region ?? null, model: config.model ?? null, profile: config.profile ?? null, credentialSources: config.credentialSources ?? [], selected, verified: false });
  if (Object.keys(configure).length) io.out(`Saved Bedrock settings: ${Object.entries(configure).map(([k, v]) => `${k}=${String(v)}`).join(", ")}`);
  // The engine reports the credential sources it sees (it may be another process than this shell).
  for (const line of bedrockSetupLines({ sources: config.credentialSources, env: { ...env, ZERO_SELECTED_PROVIDER: selected ? "bedrock" : env.ZERO_SELECTED_PROVIDER }, region: config.region, model: config.model })) io.out(line);
  io.out("");
  io.out("Not verified yet. Run with --test to send one real request.");
}

export function runConnectionsAdd(provider: string, options: ConnectionsAddOptions, deps: ConsoleCommandDeps = {}) {
  return runConsoleCommand(options, deps, async (client, io) => {
    if (isBedrockProviderId(provider)) return connectBedrock(options, deps, client, io);
    if (options.region !== undefined || options.profile !== undefined) throw new UsageError("--region and --profile apply to Amazon Bedrock only: 0security models connect bedrock --region <aws-region>");
    const apiKey = await readSecret(options, deps, "API key");
    expectOk(await client.request("POST", "/api/console/connections", {
      providerId: provider, action: "connect", apiKey,
      ...(options.accountId ? { accountId: options.accountId } : {}), ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}), ...(options.model ? { model: options.model } : {}),
    }));
    if (options.json) printJson(io, { ok: true, provider });
    else io.out(`Connected ${provider}.`);
  });
}

interface BedrockTestResult { ok: boolean; region: string; model: string | null; endpoint: string; credentialSources: string[]; kind: string; message: string; detail?: string }

/** One real minimal request. Exit 0 only when AWS answered it; a failure says which step failed and whether AWS was reached. */
async function testBedrock(options: JsonOption, client: StepClient, io: StepIo): Promise<void> {
  const test = expectOk(await client.request("POST", "/api/console/connections", { providerId: "bedrock", action: "test" })).test as BedrockTestResult;
  if (options.json) printJson(io, { provider: "bedrock", ...test });
  else {
    io.out(`Testing Amazon Bedrock: region ${test.region}, model ${test.model ?? "(none)"}, endpoint ${test.endpoint}`);
    io.out(`Credential sources seen in the environment: ${test.credentialSources.length ? test.credentialSources.join("; ") : "none (the request still tries the shared config and instance role)"}`);
  }
  if (!test.ok) throw new Error(options.json ? test.message : `bedrock check failed (${test.kind}): ${test.message}${test.detail ? `\nAWS said: ${test.detail}` : ""}`);
  if (!options.json) io.out(`bedrock works: one real request to ${test.model} in ${test.region} succeeded.`);
}

export function runConnectionsTest(provider: string, options: JsonOption, deps: ConsoleCommandDeps = {}) {
  return runConsoleCommand(options, deps, async (client, io) => {
    if (isBedrockProviderId(provider)) return testBedrock(options, client, io);
    const data = expectOk(await client.request("GET", `/api/console/models?providerId=${encodeURIComponent(provider)}&fresh=1`));
    const models = (data.models as unknown[]).length;
    const problems = (data.diagnostics as { providerId: string; message: string }[]).filter(item => item.providerId === provider);
    if (options.json) printJson(io, { provider, ok: problems.length === 0 && models > 0, models, diagnostics: problems });
    else if (problems.length || models === 0) throw new Error(problems[0]?.message ?? `${provider} is not connected or returned no models.`);
    else io.out(`${provider} works: ${models} models available.`);
    if (options.json && (problems.length || models === 0)) throw new Error(problems[0]?.message ?? `${provider} is not connected or returned no models.`);
  });
}

export interface ConnectionsRemoveOptions extends JsonOption { account?: string; yes?: boolean }
export function runConnectionsRemove(provider: string, options: ConnectionsRemoveOptions, deps: ConsoleCommandDeps = {}) {
  return runConsoleCommand(options, deps, async (client, io) => {
    if (!options.yes) throw new UsageError("Removing a connection deletes its saved credentials. Re-run with --yes.");
    expectOk(await client.request("POST", "/api/console/connections", { providerId: provider, action: "disconnect", ...(options.account ? { accountId: options.account } : {}) }));
    if (options.json) printJson(io, { ok: true, provider });
    else io.out(`Removed ${provider}${options.account ? ` account ${options.account}` : ""}.`);
  });
}

export function registerConnectionsCommand(program: Command, deps: ConsoleCommandDeps = {}): void {
  const connections = program.command("connections").description("Manage model provider connections (the web Connections page)");
  connections.command("list").description("List providers and their connection status")
    .option("--json", "Print JSON").action((o: JsonOption) => exitWhenDone(runConnectionsList(o, deps)));
  connections.command("add <provider>").description("Save and verify an API key for a provider (key from an env var or stdin)")
    .option("--key-env <VAR>", "Read the API key from this environment variable").option("--stdin", "Read the API key from stdin")
    .option("--region <region>", "Amazon Bedrock: AWS region, for example eu-central-1").option("--profile <name>", "Amazon Bedrock: AWS profile name (never a key)")
    .option("--account-id <id>", "Name this saved account").option("--base-url <url>", "Custom API endpoint").option("--model <model>", "Deployment model, where required")
    .option("--json", "Print JSON").action((p: string, o: ConnectionsAddOptions) => exitWhenDone(runConnectionsAdd(p, o, deps)));
  connections.command("test <provider>").description("Check that a connected provider answers and lists models")
    .option("--json", "Print JSON").action((p: string, o: JsonOption) => exitWhenDone(runConnectionsTest(p, o, deps)));
  connections.command("remove <provider>").description("Remove a provider's saved credentials")
    .option("--account <id>", "Remove only this saved account").option("--yes", "Confirm the removal").option("--json", "Print JSON")
    .action((p: string, o: ConnectionsRemoveOptions) => exitWhenDone(runConnectionsRemove(p, o, deps)));
}
