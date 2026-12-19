/**
 * `0 findings verify --live`: replay a finding's recipe against a running preview and record a live verdict.
 *
 * No model runs here. The recipe is data (a relative path, a deterministic matcher, and an HTTP method), the target
 * must be an origin listed in a targets file, production is refused unless it is named on the command line, and every
 * request goes through the scoped fetch: pinned to the vetted address, no redirect off the origin, bodies capped.
 * Safe methods (GET, HEAD, OPTIONS) run by default. Mutating methods need `--allow-mutating <host>` and only on a
 * preview or local target. The live verdict is stored apart from the static one and never changes severity or status.
 */
import { parse as parseYaml } from "yaml";
import { assertScopedTarget, createScopedFetch, ProbeScopeError, ScopedTargetError, type ResolveHost } from "@0/engine";
import { redactEvidence } from "@0/engine/shared";
import { expandHeaderValue, headerEnvNames, isMutatingReplayMethod, recipeMethods, recipeUsesMutatingMethod } from "@0/engine/storage";
import { checkOwnershipProof, proofRequired, type NetworkClass, type OwnershipProof } from "./live-proof.js";
import type { FindingLiveVerification, LiveVerdict, MutationAudit, LiveVerification, ReplayMatcher, ReplayRecipe, ReplayRequest } from "@0/engine/storage";

export const TARGET_KINDS = ["preview", "staging", "local", "production"] as const;
export type TargetKind = typeof TARGET_KINDS[number];

/** The shortest delay between two requests, as in `0 probe` against a public host. */
export const MIN_DELAY_MS = 200;
export const MAX_RATE_LIMIT = 1000 / MIN_DELAY_MS;
export const DEFAULT_REQUEST_BUDGET = 100;
export const MAX_REQUEST_BUDGET = 1000;
const MAX_TARGETS = 200;
const REQUEST_TIMEOUT_MS = 10_000;
const EXCERPT_CHARS = 120;

export class LiveUsageError extends Error {
  constructor(message: string) { super(message); this.name = "LiveUsageError"; }
}

export interface LiveTarget {
  /** Scheme, host and port only, as `URL.origin` writes it. */
  origin: string;
  kind: TargetKind;
  /** Requests per second, at most 5 (a 200 ms gap). */
  rateLimit: number;
  /** Requests this run may send to the origin. */
  requestBudget: number;
  /** Ownership proof the origin must serve before any replay. Required for a public preview or staging host and for production. */
  proof?: OwnershipProof;
}

/** The parsed targets file: the origins, and the environment variables a recipe's `$NAME` headers may read. */
export interface LiveTargets { targets: LiveTarget[]; allowEnv: string[] }

/** A `$NAME` header may always read a variable with this prefix; anything else must be listed in `allowEnv`. */
export const SAFE_ENV_PREFIX = "ZERO_LIVE_";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** May a recipe header read this variable? Only a ZERO_LIVE_ name or one the operator listed in the targets file. */
export function envAllowed(name: string, allowEnv: readonly string[]): boolean {
  return name.startsWith(SAFE_ENV_PREFIX) || allowEnv.includes(name);
}

/**
 * The targets file: `targets: [{ origin, kind, rateLimit?, requestBudget? }]` and an optional `allowEnv: [NAME]` naming the variables `$NAME` headers may read (ZERO_LIVE_* are always readable). An origin is written exactly (no wildcard,
 * path, query or credentials) and carries a kind, so nothing is allowed by inference.
 */
export function parseTargets(text: string): LiveTarget[] { return parseTargetsFile(text).targets; }

export function parseTargetsFile(text: string): LiveTargets {
  let doc: unknown;
  try { doc = parseYaml(text); } catch (error) { throw new LiveUsageError(`The targets file is not valid YAML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
  const list = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { targets?: unknown }).targets : undefined;
  if (!Array.isArray(list) || list.length === 0) throw new LiveUsageError("The targets file needs a non-empty 'targets' list.");
  if (list.length > MAX_TARGETS) throw new LiveUsageError(`The targets file has more than ${MAX_TARGETS} targets.`);
  const rawAllow = (doc as { allowEnv?: unknown }).allowEnv;
  if (rawAllow !== undefined && (!Array.isArray(rawAllow) || rawAllow.some(name => typeof name !== "string" || !ENV_NAME.test(name)))) throw new LiveUsageError("allowEnv must be a list of environment variable names.");
  const allowEnv = [...new Set((rawAllow as string[] | undefined) ?? [])];
  const seen = new Set<string>();
  const targets = list.map((entry, index): LiveTarget => {
    const at = `targets[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new LiveUsageError(`${at} must be a mapping.`);
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) if (!["origin", "kind", "rateLimit", "requestBudget", "proof"].includes(key)) throw new LiveUsageError(`${at} has an unknown key '${key}'.`);
    if (typeof item.origin !== "string") throw new LiveUsageError(`${at}.origin must be a string.`);
    let url: URL;
    try { url = new URL(item.origin); } catch { throw new LiveUsageError(`${at}.origin '${item.origin}' is not a URL.`); }
    if (item.origin.includes("*")) throw new LiveUsageError(`${at}.origin '${item.origin}' has a wildcard. List each origin exactly.`);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "") || item.origin.replace(/\/$/, "") !== url.origin) throw new LiveUsageError(`${at}.origin '${item.origin}' must be an origin only: scheme, host and optional port, for example ${url.origin}.`);
    if (!(TARGET_KINDS as readonly string[]).includes(String(item.kind))) throw new LiveUsageError(`${at}.kind must be one of ${TARGET_KINDS.join(", ")}.`);
    const rateLimit = item.rateLimit === undefined ? MAX_RATE_LIMIT : Number(item.rateLimit);
    if (!Number.isFinite(rateLimit) || rateLimit <= 0 || rateLimit > MAX_RATE_LIMIT) throw new LiveUsageError(`${at}.rateLimit must be more than 0 and at most ${MAX_RATE_LIMIT} requests per second.`);
    const requestBudget = item.requestBudget === undefined ? DEFAULT_REQUEST_BUDGET : Number(item.requestBudget);
    if (!Number.isInteger(requestBudget) || requestBudget < 1 || requestBudget > MAX_REQUEST_BUDGET) throw new LiveUsageError(`${at}.requestBudget must be a whole number from 1 to ${MAX_REQUEST_BUDGET}.`);
    if (seen.has(url.origin)) throw new LiveUsageError(`${at}.origin ${url.origin} is listed twice.`);
    seen.add(url.origin);
    const proof = parseProof(item.proof, at, allowEnv);
    return { origin: url.origin, kind: item.kind as TargetKind, rateLimit, requestBudget, ...(proof ? { proof } : {}) };
  });
  return { targets, allowEnv };
}

function parseProof(raw: unknown, at: string, allowEnv: readonly string[]): OwnershipProof | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LiveUsageError(`${at}.proof must be a mapping: { kind: well-known, tokenEnv: ${SAFE_ENV_PREFIX}NAME }.`);
  const proof = raw as Record<string, unknown>;
  for (const key of Object.keys(proof)) if (!["kind", "tokenEnv"].includes(key)) throw new LiveUsageError(`${at}.proof has an unknown key '${key}'.`);
  if (proof.kind !== "well-known") throw new LiveUsageError(`${at}.proof.kind must be well-known.`);
  if (typeof proof.tokenEnv !== "string" || !ENV_NAME.test(proof.tokenEnv)) throw new LiveUsageError(`${at}.proof.tokenEnv must be an environment variable name.`);
  if (!envAllowed(proof.tokenEnv, allowEnv)) throw new LiveUsageError(`${at}.proof.tokenEnv ${proof.tokenEnv} is not allowed: use a ${SAFE_ENV_PREFIX}* variable or list it in allowEnv.`);
  return { kind: "well-known", tokenEnv: proof.tokenEnv };
}

/**
 * The listed target the URL names. The URL's origin must equal a listed origin exactly. A production target is refused
 * unless `allowProduction` is the exact host typed for this run.
 */
export function selectTarget(targets: readonly LiveTarget[], liveUrl: string, allowProduction?: string): LiveTarget {
  let url: URL;
  try { url = new URL(liveUrl); } catch { throw new LiveUsageError(`--live '${liveUrl}' is not a URL.`); }
  if (url.username || url.password) throw new LiveUsageError("--live must not contain a user name or password.");
  const target = targets.find(entry => entry.origin === url.origin);
  if (!target) throw new LiveUsageError(`Refused: ${url.origin} is not listed in the targets file. Only origins listed there, exactly, are tested.`);
  if (target.kind === "production") {
    if (allowProduction === undefined) throw new LiveUsageError(`Refused: ${url.origin} is tagged production. Live checks do not run against production unless you name it for this run: pass --allow-production ${url.host}.`);
    if (allowProduction.trim().toLowerCase() !== url.host.toLowerCase()) throw new LiveUsageError(`--allow-production must be exactly the host being tested (${url.host}), not '${allowProduction}'.`);
  } else if (allowProduction !== undefined) {
    throw new LiveUsageError(`--allow-production is only for a target tagged production; ${url.origin} is tagged ${target.kind}.`);
  }
  return target;
}

/** Target kinds that may receive a mutating HTTP method when the operator opts in. Staging and production are refused. */
export const MUTATING_ALLOWED_KINDS = ["preview", "local"] as const;
export type MutatingAllowedKind = typeof MUTATING_ALLOWED_KINDS[number];

/**
 * Mutating methods are off by default. Authorise them only for the confirmed allowlisted target of kind preview or
 * local, with the exact host typed for this run. A staging or production target, a mistyped host, or a missing flag
 * refuses before any request is sent.
 */
export function authorizeMutatingReplay(
  recipes: readonly ReplayRecipe[],
  target: LiveTarget,
  allowMutating?: string,
): { ok: true } | { ok: false; reason: string } {
  const mutating = [...new Set(recipes.flatMap(recipe => recipeMethods(recipe).filter(isMutatingReplayMethod)))];
  if (mutating.length === 0) {
    if (allowMutating !== undefined) {
      return { ok: false, reason: `--allow-mutating was given, but none of the selected recipes uses POST, PUT, PATCH or DELETE. Drop the flag, or select a finding whose recipe does.` };
    }
    return { ok: true };
  }
  const host = new URL(target.origin).host;
  const methods = mutating.join(", ");
  if (allowMutating === undefined) {
    return { ok: false, reason: `Refused: recipe uses mutating method ${methods}. Mutating methods are off by default; pass --allow-mutating ${host} to authorise them for this run on a preview or local target.` };
  }
  if (allowMutating.trim().toLowerCase() !== host.toLowerCase()) {
    return { ok: false, reason: `--allow-mutating must be exactly the host being tested (${host}), not '${allowMutating}'.` };
  }
  if (!(MUTATING_ALLOWED_KINDS as readonly string[]).includes(target.kind)) {
    return { ok: false, reason: `Refused: mutating methods are not allowed on a ${target.kind} target (${target.origin}). Use a preview or local target, or drop the mutating method from the recipe.` };
  }
  return { ok: true };
}

export interface LiveCandidate { id: string; title: string; severity: string; recipe: ReplayRecipe }

export interface LiveItem {
  finding: string; title: string; severity: string; verdict: LiveVerdict; reason: string; requests: number;
  evidence?: LiveVerification["evidence"];
}

export interface LiveReport {
  mode: "live"; target: string; kind: TargetKind; selected: number; requestsSent: number; requestBudget: number;
  counts: Record<LiveVerdict, number>; items: LiveItem[];
}

export interface LiveRunOptions {
  target: LiveTarget;
  /** The typed host for a production target. */
  allowProduction?: string;
  /** The host the operator typed for this run. A public (non-local, non-private) target is refused without it. */
  acknowledgeHost?: string;
  /**
   * The typed host that opts in to mutating methods for this run. Required when any selected recipe uses POST, PUT,
   * PATCH or DELETE; only preview and local targets are accepted.
   */
  allowMutating?: string;
  /** Variables beyond ZERO_LIVE_* that `$NAME` headers may read: the `allowEnv` of the targets file. */
  allowEnv?: readonly string[];
  /** `--skip-ownership-proof`: waive the proof for a public preview or staging host. Never waives it for production. */
  skipOwnershipProof?: boolean;
  /** Builds the transport from the vetted address. Tests only: the default is the scoped fetch. */
  transport?(scoped: Parameters<typeof createScopedFetch>[0]): typeof fetch;
  env?: NodeJS.ProcessEnv;
  resolve?: ResolveHost;
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** Called once per finding with the verdict to store. */
  save(candidate: LiveCandidate, record: LiveVerification): void | Promise<void>;
}

interface Seen { status: number; headers: Headers; body: string }

/** Does the matcher hold on this response, and what short excerpt shows it? Pure and deterministic. */
export function evaluateMatcher(matcher: ReplayMatcher, seen: Seen, secrets: readonly string[] = []): { held: boolean; excerpt?: string } {
  switch (matcher.type) {
    case "status": return { held: seen.status === matcher.equals };
    case "body-contains": {
      const at = seen.body.indexOf(matcher.text);
      if (at < 0) return { held: false };
      // Redact a wide window first and cut the excerpt from the redacted text: cutting first could split a secret in
      // half and leave a piece that no pattern recognises.
      const window = seen.body.slice(Math.max(0, at - WINDOW), at + matcher.text.length + WINDOW);
      const safe = redacted(window, secrets);
      const needle = redacted(matcher.text, secrets);
      const found = safe.indexOf(needle);
      if (found < 0 || needle.includes("[removed]")) return { held: true, excerpt: "[matched text withheld: it contains a credential]" };
      return { held: true, excerpt: cut(safe.slice(Math.max(0, found - 30), found + needle.length + 30)) };
    }
    case "header-equals": {
      const value = seen.headers.get(matcher.name);
      return value !== null && value === matcher.value ? { held: true, excerpt: cut(redacted(`${matcher.name}: ${value}`, secrets)) } : { held: false };
    }
  }
}

const WINDOW = 1000;

/**
 * Whitespace flattened, then every credential the run sent (a response may echo it) and anything redactEvidence knows
 * (Authorization, Cookie, Set-Cookie, token-like values, URL credentials) removed.
 */
const redacted = (text: string, secrets: readonly string[]): string => {
  let flat = text.replace(/\s+/g, " ").trim();
  for (const secret of secrets) if (secret.length >= 4) flat = flat.split(secret).join("[removed]");
  return redactEvidence(flat);
};

const cut = (text: string): string => text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS - 1)}…` : text;

class Blocked extends Error {
  constructor(message: string, readonly fatal = false) { super(message); this.name = "Blocked"; }
}

/**
 * Replay every candidate's recipe against the target. The scope guard runs once, before any request; a refusal blocks
 * every finding without sending anything.
 */
export async function runLiveVerification(candidates: LiveCandidate[], options: LiveRunOptions): Promise<LiveReport> {
  const { target } = options;
  const url = new URL(target.origin);
  const counts: Record<LiveVerdict, number> = { confirmed: 0, "not-reproduced": 0, blocked: 0 };
  const items: LiveItem[] = [];
  let sent = 0;
  const finish = async (candidate: LiveCandidate, verdict: LiveVerdict, reason: string, requests: number, evidence?: LiveVerification["evidence"], mutations: readonly MutationAudit[] = []): Promise<void> => {
    const record: LiveVerification = { verdict, reason, target: target.origin, checkedAt: options.now().toISOString(), requests, ...(mutations.length ? { mutations: [...mutations] } : {}), ...(evidence && Object.keys(evidence).length ? { evidence } : {}) };
    await options.save(candidate, record);
    counts[verdict]++;
    items.push({ finding: candidate.id, title: candidate.title, severity: candidate.severity, verdict, reason, requests, ...(record.evidence ? { evidence: record.evidence } : {}) });
  };

  // Mutating methods: refuse at the run boundary before scope or ownership, so a missing opt-in never opens a socket.
  const mutating = authorizeMutatingReplay(candidates.map(c => c.recipe), target, options.allowMutating);
  if (!mutating.ok) throw new LiveUsageError(mutating.reason);
  const selectsMutating = candidates.some(c => recipeUsesMutatingMethod(c.recipe));

  let fetcher: typeof fetch | undefined;
  let refusal: string | undefined;
  let network: NetworkClass = "public";
  try {
    // The targets file names this origin exactly, which authorises a local or private one. A public host also needs the
    // host typed on the command line for this run, so a committed file alone never sends traffic to the internet.
    const scoped = await assertScopedTarget(url, { scopeHosts: [url.host.toLowerCase()], ...(options.acknowledgeHost !== undefined ? { acknowledge: options.acknowledgeHost } : {}), ...(options.resolve ? { resolve: options.resolve } : {}), ...(options.env ? { env: options.env } : {}) });
    const scope = { target: scoped.url, host: scoped.host, addresses: scoped.addresses, network: scoped.network };
    fetcher = options.transport ? options.transport(scope) : createScopedFetch(scope);
    network = scoped.network;
  } catch (error) {
    if (!(error instanceof ScopedTargetError)) throw error;
    refusal = `scope guard refused: ${error.message.replace("add --acknowledge-host", "pass --acknowledge-host")}`;
  }

  const delay = Math.ceil(1000 / target.rateLimit);
  let aborted: string | undefined = refusal;
  // Ownership proof: before any replay, and a failure blocks every finding for the origin. The token is also kept out
  // of every stored excerpt, in case a response echoes it.
  const proofSecrets: string[] = [];
  if (!aborted) {
    // A mutating method on any non-local host needs a configured, valid proof; --skip-ownership-proof does not waive it.
    const mutatingNeedsProof = selectsMutating && target.kind !== "local" && network !== "loopback";
    const required = mutatingNeedsProof || proofRequired(target.kind, network, options.skipOwnershipProof === true);
    if (target.proof) {
      const token = (options.env ?? process.env)[target.proof.tokenEnv];
      if (token) proofSecrets.push(token, token.trim());
      const result = await checkOwnershipProof(target.origin, target.proof, fetcher!, options.env ?? process.env);
      sent += result.ok ? 1 : result.requests;
      if (!result.ok) aborted = result.reason;
    } else if (required) {
      aborted = mutatingNeedsProof
        ? `ownership proof required: mutating methods on ${target.origin} need a proof (proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_<NAME> }) in the targets file; --skip-ownership-proof does not waive it`
        : target.kind === "production"
        ? "ownership proof required: a production target needs a proof (proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_<NAME> }) in the targets file; --skip-ownership-proof does not waive it"
        : `ownership proof required: ${target.origin} is a public ${target.kind} host. Add proof: { kind: well-known, tokenEnv: ZERO_LIVE_PROOF_<NAME> } to its targets entry, or pass --skip-ownership-proof for this run (weaker: nothing shows you control the host)`;
    }
  }
  for (const candidate of candidates) {
    if (aborted) { await finish(candidate, "blocked", aborted, 0); continue; }
    const steps: Array<{ name: "baseline" | "attack" | "control"; request: ReplayRequest }> = [
      ...(candidate.recipe.baseline ? [{ name: "baseline" as const, request: candidate.recipe.baseline }] : []),
      { name: "attack", request: { method: candidate.recipe.method, path: candidate.recipe.path, ...(candidate.recipe.headers ? { headers: candidate.recipe.headers } : {}) } },
      ...(candidate.recipe.control ? [{ name: "control" as const, request: candidate.recipe.control }] : []),
    ];
    if (sent + steps.length > target.requestBudget) { await finish(candidate, "blocked", `request budget exhausted (${sent} of ${target.requestBudget} used, this recipe needs ${steps.length})`, 0); continue; }
    const evidence: NonNullable<LiveVerification["evidence"]> = {};
    const secrets = new Set<string>(proofSecrets);
    const held: Partial<Record<"baseline" | "attack" | "control", boolean>> = {};
    const audit: MutationAudit[] = [];
    let requests = 0;
    try {
      for (const step of steps) {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(step.request.headers ?? {})) {
          // `$NAME` or `${NAME}`, alone or inside a larger value (`Bearer $ZERO_LIVE_TOKEN`). Every name must pass the same allowlist.
          const env = options.env ?? process.env;
          for (const ref of headerEnvNames(value)) if (!envAllowed(ref, options.allowEnv ?? [])) throw new Blocked(`header ${name} reads ${ref}, which is not allowed: name it in allowEnv in the targets file or use a ${SAFE_ENV_PREFIX}* variable`);
          const resolved = expandHeaderValue(value, ref => {
            const found = env[ref];
            if (found === undefined || found === "") throw new Blocked(`the environment variable ${ref} for header ${name} is not set`);
            if (!/^[\t\x20-\x7e]*$/.test(found)) throw new Blocked(`the value of ${ref} for header ${name} is not printable ASCII on one line`);
            secrets.add(found);
            return found;
          });
          headers[name] = resolved;
          if (resolved === "") throw new Blocked(`header ${name} has an empty value`);
          // The whole expanded value too, so a response echoing `Bearer <token>` is stripped as one piece.
          secrets.add(resolved);
        }
        const dest = new URL(step.request.path, url);
        if (dest.origin !== url.origin) throw new Blocked(`the ${step.name} path leaves the origin`);
        if (sent > 0) await options.sleep(delay);
        requests++; sent++;
        let response: Response;
        let body = "";
        try {
          response = await fetcher!(dest, { method: step.request.method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
          // Audit trail for state-changing requests: method, host, path without the query, status. Never body or headers.
          if (isMutatingReplayMethod(step.request.method)) audit.push({ at: options.now().toISOString(), method: step.request.method, host: dest.host, path: dest.pathname, status: response.status });
          body = step.request.method === "HEAD" ? "" : await response.text();
        } catch (error) {
          if (error instanceof ProbeScopeError) throw new Blocked(error.message);
          throw new Blocked(`unreachable: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        }
        const status = response.status;
        evidence[`${step.name}Status` as "attackStatus"] = status;
        if (status === 429) throw new Blocked(`the target answered 429 to the ${step.name} request; the run stopped`, true);
        if (step.name === "baseline" && status >= 500) throw new Blocked(`the baseline request got ${status}; the target is not healthy`);
        const result = evaluateMatcher(candidate.recipe.expect, { status, headers: response.headers, body }, [...secrets]);
        held[step.name] = result.held;
        if (step.name === "attack" && result.excerpt) evidence.matched = result.excerpt;
      }
    } catch (error) {
      if (!(error instanceof Blocked)) throw error;
      if (error.fatal) aborted = error.message;
      await finish(candidate, "blocked", error.message, requests, evidence, audit);
      continue;
    }
    if (!held.attack) await finish(candidate, "not-reproduced", `the attack request returned ${evidence.attackStatus} and the expected match did not hold; the preview may lack the data, auth or config`, requests, evidence, audit);
    else if (held.baseline) await finish(candidate, "not-reproduced", "the expected match also holds on the baseline request, so it does not show the finding", requests, evidence, audit);
    else if (held.control) await finish(candidate, "not-reproduced", "the expected match also holds on the control request, so it does not show the finding", requests, evidence, audit);
    else await finish(candidate, "confirmed", `the expected match held on the attack request${candidate.recipe.control ? " and not on the control" : ""}${candidate.recipe.baseline ? " or the baseline" : ""}`, requests, evidence, audit);
  }
  return { mode: "live", target: target.origin, kind: target.kind, selected: candidates.length, requestsSent: sent, requestBudget: target.requestBudget, counts, items };
}

export function renderLiveReport(report: LiveReport): string {
  const c = report.counts;
  const lines = [
    `Live verification of ${report.target} (${report.kind}; experimental, advisory)`,
    `Selected ${report.selected}, requests sent ${report.requestsSent} of ${report.requestBudget}`,
    `confirmed ${c.confirmed}, not-reproduced ${c["not-reproduced"]}, blocked ${c.blocked}`,
    "A live verdict is stored apart from the code-based one and changes no severity or status. not-reproduced does not mean false positive.",
  ];
  if (report.items.length) lines.push("");
  for (const item of report.items) {
    const status = item.evidence ? ` (${[["baseline", item.evidence.baselineStatus], ["attack", item.evidence.attackStatus], ["control", item.evidence.controlStatus]].filter(([, s]) => s !== undefined).map(([n, s]) => `${n} ${s}`).join(", ")})` : "";
    lines.push(`  ${item.verdict.padEnd(15)} ${item.severity.padEnd(8)} ${item.finding.slice(0, 8)} ${item.title.slice(0, 60)}${status}  [${item.reason}]${item.evidence?.matched ? ` matched: ${item.evidence.matched}` : ""}`);
  }
  return lines.join("\n");
}

export type { FindingLiveVerification };
