/**
 * Proof routes of the web console (/api/redteam/proofs/...): the proof loop of red-team findings (engine redteam/proof). Proofs live
 * in `.redteam/proofs/<id>.json` beside `.redteam/runs/`. Reproduce and re-attack run as console jobs (kind proof, redteam-jobs-routes.ts);
 * these routes read proofs and record a fix. The state is never written by a route: it is worked out from the recorded steps.
 *
 *   GET  /api/redteam/proofs[?config=&run=&finding=]   summaries, newest change first (run: one run's proofs; finding: a code finding's)
 *   GET  /api/redteam/proofs/:id[?config=]             the record, its status, the sentence that describes it and Markdown
 *   POST /api/redteam/proofs/:id/fix                   { source, text, previous?, summary? }: record the fix that was applied
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import {
  appendStep, configHash, FIX_SOURCES, listProofs, PROOF_ID, PROOF_LIMITS, ProofError, proofMarkdown, proofSentence, proofState, proofsDirOf, readProof, saveProof,
  unifiedLineDiff, type FixSource, type ProofRecord,
} from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";
import { loadRun } from "./redteam-store.js";
import { memberTeamsOf, teamVisible } from "./redteam-teams.js";
import { loadConfig } from "../commands/redteam-config-run.js";

const MAX_BODY = 2 * PROOF_LIMITS.diffChars + 4096;
const FINGERPRINT = /^[A-Za-z0-9:._-]{4,200}$/;

const segment = (value: string): string => { try { return decodeURIComponent(value); } catch { throw new WebRequestError("Bad path.", 400); } };

/** Answers its own paths and returns true, or returns false for any other path. */
export async function handleRedteamProofRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const match = /^\/api\/redteam\/proofs(?:\/([^/]+)(\/fix)?)?$/.exec(url.pathname);
  if (!match) return false;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";
  const { configPath, dir: runsDir } = runsLocation(context.root, url.searchParams.get("config"));
  const dir = resolveInProject(context.root, proofsDirOf(runsDir), "proofs directory", { followLeaf: true });
  const teams = memberTeamsOf(context, req);
  // A proof follows its run: another team's run, or one whose owner cannot be read, answers like a proof that does not exist.
  const visible = (runId: string): boolean => {
    if (teams === null) return true;
    const loaded = loadRun(runsDir, runId);
    return "run" in loaded && teamVisible(loaded.run.team, teams);
  };
  try {
    if (!match[1]) {
      if (!reading) throw new WebRequestError("Use GET to list proofs.", 405);
      const run = url.searchParams.get("run") ?? undefined; const finding = url.searchParams.get("finding") ?? undefined;
      if (finding !== undefined && !FINGERPRINT.test(finding)) throw new WebRequestError("finding must be a fingerprint.", 400);
      const listed = listProofs(dir, undefined, { ...(run ? { runId: run } : {}), ...(finding ? { fingerprint: finding } : {}) });
      json(res, 200, { proofs: listed.proofs.filter(proof => visible(proof.runId)), skipped: listed.skipped });
      return true;
    }
    const id = segment(match[1]);
    if (!PROOF_ID.test(id)) { json(res, 404, { error: "not a proof id" }); return true; }
    const record = readProof(dir, id);
    if (!record || !visible(record.origin.runId)) { json(res, 404, { error: "Not found" }); return true; }
    if (!match[2]) {
      if (!reading) throw new WebRequestError("Use GET to read a proof.", 405);
      json(res, 200, view(record));
      return true;
    }
    if (method !== "POST") throw new WebRequestError("Use POST to record a fix.", 405);
    const body = await readJsonObject<{ source: unknown; text: unknown; previous: unknown; summary: unknown }>(req, MAX_BODY);
    const unknown = Object.keys(body).filter(key => !["source", "text", "previous", "summary"].includes(key));
    if (unknown.length) throw new WebRequestError(`Unknown field: ${unknown[0]!.slice(0, 40)}.`, 400);
    if (typeof body.source !== "string" || !(FIX_SOURCES as readonly string[]).includes(body.source)) throw new WebRequestError(`source must be one of ${FIX_SOURCES.join(", ")}.`, 400);
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > PROOF_LIMITS.diffChars) throw new WebRequestError(`text must be the change, 1 to ${PROOF_LIMITS.diffChars} characters.`, 400);
    if (body.previous !== undefined && (typeof body.previous !== "string" || body.previous.length > PROOF_LIMITS.diffChars)) throw new WebRequestError("previous must be text.", 400);
    if (body.summary !== undefined && typeof body.summary !== "string") throw new WebRequestError("summary must be text.", 400);
    const source = body.source as FixSource;
    const text = body.text.replace(/\r\n?/g, "\n");
    const previous = typeof body.previous === "string" && body.previous.trim() ? body.previous.replace(/\r\n?/g, "\n") : undefined;
    const name = source === "hardened-prompt" ? "system-prompt.txt" : source === "guardrail-config" ? "guardrail.yaml" : "change.diff";
    const diff = previous !== undefined ? unifiedLineDiff(previous, text, name) || "(no change)" : text;
    const summary = typeof body.summary === "string" && body.summary.trim() ? body.summary : source === "hardened-prompt" ? "Hardened system prompt, entered in the console" : source === "guardrail-config" ? "Guardrail config, entered in the console" : "Config change, entered in the console";
    let hash = record.origin.configHash;
    try { hash = configHash(loadConfig(configPath, path => readFileSync(path, "utf8"))); } catch { /* the re-attack checks the config; the fix keeps the run's hash */ }
    const next = appendStep(record, { kind: "fix", configHash: hash, models: record.origin.models, source, summary, diff, ...(source === "hardened-prompt" ? { systemPrompt: text.trim() } : {}) });
    saveProof(dir, next);
    json(res, 200, view(next));
    return true;
  } catch (error) {
    if (error instanceof ProofError) { json(res, 400, { error: error.message }); return true; }
    throw error;
  }
}

function view(record: ProofRecord) {
  const status = proofState(record);
  return { record, status, sentence: proofSentence(record, status), markdown: proofMarkdown(record) };
}
