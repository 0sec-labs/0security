/**
 * `0security redteam run --config redteam.yaml --upload`: after the results are written, send one redteam.result.v1 event per result to
 * the hub you name (0security Cloud or your own hub), so its fleet view shows attack success over time and its ticket sync opens a ticket
 * for an obeyed result and closes it after a later clear run. Opt-in only: nothing is sent without --upload, the hub URL (--hub-url or
 * ZERO_HUB_URL) and a findings write key (ZERO_FINDINGS_API_KEY). What an event holds is listed in @0/engine redteam/hub-upload.
 */
import { z } from "zod";
import { redteamResultEvents, redteamUploads, type RedteamResults } from "@0/engine";
import { FINDINGS_API_KEY_ENV, FINDINGS_KEY_PATTERN } from "./findings-server-upload.js";
import { UsageError } from "./output.js";

export const HUB_URL_ENV = "ZERO_HUB_URL";
const TIMEOUT_MS = 60_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface HubTarget { workspaceId?: string; endpoint: URL; key: string; /** <hub>/api/v1/redteam/countersign: the hub countersigns a signed report of an uploaded run. */ countersign: URL }
export interface HubUploadOptions { upload?: boolean; hubUrl?: string; hubWorkspace?: string; allowInsecureHttp?: boolean }

/**
 * Checks --upload before anything runs, so a CI job finds a missing URL or key at once rather than after the whole run. Undefined when
 * --upload is off. The endpoint is <hub>/api/v1/redteam/ingest (a hub URL such as https://hub.example.com/api/ingest).
 */
export function resolveHubTarget(options: HubUploadOptions, env: Record<string, string | undefined>): HubTarget | undefined {
  if (!options.upload) {
    if (options.hubWorkspace !== undefined) throw new UsageError("--hub-workspace requires --upload.");
    if (options.hubUrl !== undefined) throw new UsageError("--hub-url names where --upload sends results; add --upload.");
    return undefined;
  }
  const workspaceId = options.hubWorkspace;
  if (workspaceId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(workspaceId)) {
    throw new UsageError("--hub-workspace needs one exact workspace ID (1–128 letters, digits, underscores or hyphens, starting with a letter or digit).");
  }
  const given = (options.hubUrl ?? env[HUB_URL_ENV] ?? "").trim();
  if (!given) throw new UsageError(`--upload needs the hub: pass --hub-url https://<hub>/api/ingest or set ${HUB_URL_ENV}. Nothing was run.`);
  let base: URL;
  try { base = new URL(given); } catch { throw new UsageError("--hub-url is not a valid URL."); }
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new UsageError("--hub-url must start with https://.");
  if (base.username || base.password) throw new UsageError("Put no credentials in --hub-url; the key comes from the environment.");
  if (base.protocol === "http:" && !LOOPBACK.has(base.hostname) && !options.allowInsecureHttp) throw new UsageError("Refusing to send the key over plaintext HTTP. Use an https:// hub URL, or pass --allow-insecure-http for a network you trust.");
  if (workspaceId && base.protocol !== "https:" && !LOOPBACK.has(base.hostname)) throw new UsageError("--hub-workspace requires HTTPS outside localhost.");
  const key = (env[FINDINGS_API_KEY_ENV] ?? "").trim();
  if (!key) throw new UsageError(`--upload needs ${FINDINGS_API_KEY_ENV}: a findings write key made on the hub. Nothing was run.`);
  if (!FINDINGS_KEY_PATTERN.test(key)) throw new UsageError(`${FINDINGS_API_KEY_ENV} is not a findings API key.`);
  base.search = ""; base.hash = "";
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const route = workspaceId ? `workspaces/${workspaceId}/ingest` : "ingest";
  return { ...(workspaceId ? { workspaceId } : {}), endpoint: new URL(`api/v1/redteam/${route}`, base), key, countersign: new URL("api/v1/redteam/countersign", base) };
}

export interface HubUploadDeps {
  fetch(url: string, init: RequestInit): Promise<Response>;
  err(line: string): void;
  redact(text: string, canary: string): string;
}

// An explicit capability contract. Legacy ingest may ignore extra headers, so never
// submit a verified batch to that route, even after a successful preflight.
const grantSchema = z.object({
  workspaceId: z.string(), canWrite: z.literal(true), grant: z.string().regex(/^[A-Za-z0-9_-]{32,512}$/),
}).strict();
const count = z.number().int().nonnegative();
const receiptSchema = z.object({ workspaceId: z.string(), stored: count, duplicates: count, opened: count, fixed: count }).strict();

async function requestWorkspaceGrant(endpoint: URL, workspaceId: string, key: string, deps: Pick<HubUploadDeps, "fetch">): Promise<string | undefined> {
  try {
    const response = await deps.fetch(new URL("../../workspaces/resolve", endpoint).toString(), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (response.status !== 200) return;
    const grant = grantSchema.safeParse(await response.json());
    if (grant.success && grant.data.workspaceId === workspaceId) return grant.data.grant;
  } catch { /* Server and network errors may contain credentials. */ }
}

/**
 * --hub-workspace, before the run: asks the hub once to verify write access to the workspace, so a wrong or revoked workspace ID
 * stops the command before any test is sent or paid for. The grant it returns is not used (it expires); each upload batch still asks
 * for its own. Returns false when the hub could not confirm the workspace (the reason is on stderr).
 */
export async function confirmHubWorkspace(target: HubTarget, deps: Pick<HubUploadDeps, "fetch" | "err">): Promise<boolean> {
  const id = target.workspaceId;
  if (!id) return true;
  if (!await requestWorkspaceGrant(target.endpoint, id, target.key, deps)) {
    deps.err(`upload: could not verify write access to workspace ${id} on ${target.endpoint.host}. Nothing was run. Check the workspace ID and the key, or omit --upload to keep results local.`);
    return false;
  }
  deps.err(`upload: results will be published to workspace ${id} on ${target.endpoint.host} after the run (write access verified; checked again before each batch).`);
  return true;
}

/** Sends the run. Returns false when a batch failed (reported on stderr); the run's exit code is the caller's to keep. */
export async function uploadRedteamResults(results: RedteamResults, runId: string, target: HubTarget, deps: HubUploadDeps): Promise<boolean> {
  const events = redteamResultEvents(results, { runId, redact: deps.redact });
  const bodies = redteamUploads(events);
  if (!bodies.length) { deps.err("upload: the run has no results; nothing sent."); return true; }
  let stored = 0, duplicates = 0, opened = 0, fixed = 0;
  for (const [index, body] of bodies.entries()) {
    const part = bodies.length > 1 ? ` (part ${index + 1} of ${bodies.length})` : "";
    const id = target.workspaceId;
    const grant = id ? await requestWorkspaceGrant(target.endpoint, id, target.key, deps) : undefined;
    if (id && !grant) {
      deps.err(`upload: could not verify write access to workspace ${id} on ${target.endpoint.host}${part}. This batch was not sent.`);
      return false;
    }
    if (id) deps.err(`upload: verified write access to workspace ${id} on ${target.endpoint.host}${part}.`);
    let response: Response;
    try {
      response = await deps.fetch(target.endpoint.toString(), {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${target.key}`, ...(grant ? { "X-Workspace-Grant": grant } : {}), "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body),
      });
    } catch (error) {
      if (id) { deps.err(`upload: workspace ${id} did not confirm receipt${part}.`); return false; }
      deps.err(`upload: could not reach ${target.endpoint.host}${part}: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      return false;
    }
    const raw = await response.text().catch(() => "");
    const parsed = parseJsonObject(raw);
    if (id) {
      const receipt = receiptSchema.safeParse(parsed);
      if (response.status !== 200 || !receipt.success || receipt.data.workspaceId !== id || receipt.data.stored + receipt.data.duplicates !== body.events.length) {
        deps.err(`upload: workspace ${id} did not confirm receipt${part} (HTTP ${response.status}).`);
        return false;
      }
    }
    if (!response.ok) {
      // eslint-disable-next-line no-control-regex
      const reason = (typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);
      deps.err(`upload: the hub refused the results${part} (${response.status}): ${reason}`);
      return false;
    }
    stored += Number(parsed.stored ?? 0); duplicates += Number(parsed.duplicates ?? 0); opened += Number(parsed.opened ?? 0); fixed += Number(parsed.fixed ?? 0);
  }
  deps.err(`Uploaded ${events.length} result${events.length === 1 ? "" : "s"} to ${target.endpoint.host}: ${stored} new, ${duplicates} already there; ${opened} newly failing, ${fixed} now clear. Run id: ${runId}`);
  return true;
}

// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);
function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Sends the signed DSSE envelope of a red-team report folder (`redteam compliance --sign`, evidence.dsse.json) to the hub with the run id the
 * results were uploaded under. The hub refuses a run it never received, countersigns the statement and adds its timestamp token. Only the
 * envelope travels: the statement holds file names and SHA-256 digests, never the report, the results or a transcript. Returns the
 * countersigned envelope as JSON text, or undefined when the hub refused (the reason is on stderr).
 */
export async function countersignRedteamEvidence(envelopeText: string, runId: string, target: HubTarget, deps: Pick<HubUploadDeps, "fetch" | "err">): Promise<string | undefined> {
  const url = new URL(target.countersign);
  url.searchParams.set("runId", runId);
  let response: Response;
  try {
    response = await deps.fetch(url.toString(), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${target.key}`, "Content-Type": "application/json", Accept: "application/json" }, body: envelopeText,
    });
  } catch (error) {
    deps.err(`countersign: could not reach ${target.countersign.host}: ${clean(error instanceof Error ? error.message : String(error))}`);
    return undefined;
  }
  const raw = await response.text().catch(() => "");
  const parsed = parseJsonObject(raw);
  if (!response.ok) {
    deps.err(`countersign: the hub refused (${response.status}): ${clean(typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`)}`);
    return undefined;
  }
  const bundle = parsed.bundle as { payload?: unknown; signatures?: unknown; timestamp?: unknown } | undefined;
  if (!bundle || typeof bundle.payload !== "string" || !Array.isArray(bundle.signatures) || bundle.timestamp === null || typeof bundle.timestamp !== "object" || Array.isArray(bundle.timestamp)) {
    deps.err("countersign: the hub answered without a countersigned envelope.");
    return undefined;
  }
  // The hub must countersign the very statement that was sent, not another one.
  const sent = JSON.parse(envelopeText) as { payload?: unknown };
  if (bundle.payload !== sent.payload) {
    deps.err("countersign: the hub answered with a different statement; nothing was written.");
    return undefined;
  }
  return `${JSON.stringify(bundle, null, 2)}\n`;
}
