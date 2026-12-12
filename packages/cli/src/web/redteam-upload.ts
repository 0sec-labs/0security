/**
 * POST /api/redteam/runs: store the results of a red-team run made elsewhere (for example `redteam run` in CI) in the run
 * history next to a config, so the console shows it like a run started here.
 *
 *   { config?, kind: "attack" | "eval", results: {...}, team? } -> 201 { id, configPath }
 *
 * The results are untrusted. They are stored by the same code as the CLI's history (credential-like text masked, plain JSON
 * only, at most 8 MiB, nesting limited) and every view of a stored run clips and cleans it again. Nothing is executed.
 * The run belongs to its config's team; without a config file it takes `team` from the body, which must be one of the
 * caller's teams when the caller is team-limited.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defaultRedact, HistoryError, saveRun, TEAM_NAME } from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { runsLocation } from "./redteam-routes.js";
import { parseRun, RUN_SCHEMA } from "./redteam-store.js";
import { assertMayOwn, configTeam, configVisible, type MemberTeams } from "./redteam-teams.js";

/** The history keeps runs up to 8 MiB; the body may be a little larger before credential masking shortens it. */
export const MAX_UPLOAD_BYTES = 9 * 1024 * 1024;
const BODY_KEYS = new Set(["config", "kind", "results", "team"]);
const MAX_CONFIG_BYTES = 1024 * 1024;

/** The history's credential masking, plus this server's own API keys in case a pipeline logged one into the results. */
const credentialMask = (text: string): string => defaultRedact(text).replace(/\b0_(?:sa|find)_[A-Za-z0-9_-]{20,}/g, "***");

export async function handleRunUpload(req: IncomingMessage, res: ServerResponse, root: string, teams: MemberTeams): Promise<void> {
  const body = await readJsonObject<Record<string, unknown>>(req, MAX_UPLOAD_BYTES);
  const unknown = Object.keys(body).filter(key => !BODY_KEYS.has(key));
  if (unknown.length) throw new WebRequestError(`Unknown field: ${unknown[0]!.slice(0, 40)}.`, 400);
  if (body["config"] !== undefined && typeof body["config"] !== "string") throw new WebRequestError("config must be a file path.", 400);
  const kind = body["kind"];
  if (kind !== "attack" && kind !== "eval") throw new WebRequestError("kind must be attack (redteam run) or eval (redteam evals).", 400);
  const results = body["results"];
  if (!results || typeof results !== "object" || Array.isArray(results)) throw new WebRequestError("results must be the JSON object the run wrote.", 400);
  const given = body["team"];
  if (given !== undefined && (typeof given !== "string" || !TEAM_NAME.test(given))) throw new WebRequestError("team must be a team name.", 400);

  const { configPath, dir } = runsLocation(root, (body["config"] as string | undefined) || null);
  let configText: string | undefined;
  try {
    const stat = lstatSync(configPath);
    if (!stat.isFile()) throw new WebRequestError("config is not a regular file.", 400);
    if (stat.size <= MAX_CONFIG_BYTES) configText = readFileSync(configPath, "utf8");
  } catch (error) { if (error instanceof WebRequestError) throw error; }

  let team: string | undefined;
  if (configText !== undefined) {
    // Uploading next to another team's config answers like a config that does not exist.
    if (!configVisible(configPath, teams)) throw new WebRequestError("config does not exist.", 404);
    const owner = configTeam(configPath);
    team = "team" in owner ? owner.team : undefined;
    if (given !== undefined && given !== team) throw new WebRequestError("team must match the config's team.", 400);
  } else {
    team = given as string | undefined;
    assertMayOwn(team, teams);
  }

  const configHash = createHash("sha256").update(configText ?? "").digest("hex");
  try {
    // Store only what the console can show, checked before anything is written (a store prunes the oldest runs).
    const probe = "20000101T000000Z-00000000";
    try { parseRun(JSON.stringify({ schema: RUN_SCHEMA, id: probe, kind, createdAt: new Date().toISOString(), results }), probe); }
    catch (error) { throw new WebRequestError(`results are not a ${kind === "attack" ? "redteam run" : "redteam evals"} results file: ${error instanceof Error ? error.message : "unreadable"}`, 422); }
    const saved = saveRun(kind, results, { dir, configFile: configPath, configHash, ...(team ? { team } : {}), redact: credentialMask });
    json(res, 201, { id: saved.id, configPath });
  } catch (error) {
    if (error instanceof HistoryError) throw new WebRequestError(`The run was not stored: ${error.message}`, 400);
    throw error;
  }
}
