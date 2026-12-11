/**
 * Prompt routes of the web console (/api/prompts/...): the prompt folder of the console's project (`prompts/` by default, or `?dir=`
 * inside the project), its versions and labels, diffs, and eval scores per version from the saved runs in `.redteam/runs`.
 *
 * `GET /api/prompts/<name>?label=production` is the runtime read: an app or a CI job asks the console for the version a label points
 * at. It needs the `prompts.read` permission in team mode; moving a label or recording a version needs `prompts.write`
 * (enterprise/src/rbac/routes.ts). Content is read from files only; nothing is fetched from a network.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  diffPrompts, PROMPT_NAME, PromptError, PromptStore, PromptStoreError, scoresByVersion, shortVersion, type ResolvedPrompt, type VersionedCell,
} from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";
import { listRuns, rawResults } from "./redteam-store.js";

const MAX_BODY = 4 * 1024;
const DEFAULT_DIR = "prompts";
const MAX_RUNS = 200;

export type PromptsRouteContext = Pick<RedteamRouteContext, "root" | "actor">;

const segment = (value: string): string => { try { return decodeURIComponent(value); } catch { throw new WebRequestError("Bad path.", 400); } };

function storeFor(context: PromptsRouteContext, url: URL): PromptStore {
  return new PromptStore(resolveInProject(context.root, url.searchParams.get("dir") || DEFAULT_DIR, "dir", { followLeaf: true }));
}

const view = (found: ResolvedPrompt) => ({
  name: found.name, version: found.version, shortVersion: shortVersion(found.version), source: found.source, ...(found.label ? { label: found.label } : {}),
  template: found.content.template, variables: found.content.variables, ...(found.content.model ? { model: found.content.model } : {}),
  ...(found.content.settings ? { settings: found.content.settings } : {}), ...(found.description ? { description: found.description } : {}),
});

/** Scores per version of `name` from the saved eval runs beside the config (`?config=`, default redteam.yaml). */
function results(context: PromptsRouteContext, url: URL, name: string) {
  let dir: string;
  try { dir = runsLocation(context.root, url.searchParams.get("config")).dir; } catch (error) { if (error instanceof WebRequestError) throw error; return { versions: [], runs: 0 }; }
  const listed = listRuns(dir);
  const runs: { id: string; createdAt: string; cells: VersionedCell[] }[] = [];
  for (const meta of listed.runs.filter(run => run.kind === "eval").slice(0, MAX_RUNS)) {
    const raw = rawResults(dir, meta.id) as { cells?: unknown } | undefined;
    if (!raw || !Array.isArray(raw.cells)) continue;
    const cells = raw.cells.filter((cell): cell is VersionedCell => typeof cell === "object" && cell !== null && typeof (cell as VersionedCell).prompt === "string"
      && typeof (cell as VersionedCell).status === "string" && typeof (cell as VersionedCell).target === "string");
    runs.push({ id: meta.id, createdAt: meta.createdAt, cells });
  }
  return { versions: scoresByVersion(name, runs), runs: runs.length };
}

/** Answers /api/prompts and /api/prompts/... and returns true, or returns false for any other path. */
export async function handlePromptsRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: PromptsRouteContext): Promise<boolean> {
  if (url.pathname !== "/api/prompts" && !url.pathname.startsWith("/api/prompts/")) return false;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";
  const by = context.actor?.(req);
  try {
    const store = storeFor(context, url);
    if (url.pathname === "/api/prompts") {
      if (!reading) throw new WebRequestError("Use GET to list prompts.", 405);
      json(res, 200, { dir: url.searchParams.get("dir") || DEFAULT_DIR, prompts: store.list() });
      return true;
    }
    const match = /^\/api\/prompts\/([^/]+)(?:\/(history|diff|results|commit|labels|rollback))?$/.exec(url.pathname);
    if (!match) { json(res, 404, { error: "Not found" }); return true; }
    const name = segment(match[1]!);
    if (!PROMPT_NAME.test(name)) { json(res, 404, { error: "not a prompt name" }); return true; }
    const action = match[2];

    if (!action) {
      if (!reading) throw new WebRequestError("Use GET to read a prompt.", 405);
      const label = url.searchParams.get("label"); const version = url.searchParams.get("version");
      if (label && version) throw new WebRequestError("Give label or version, not both.", 400);
      json(res, 200, view(store.resolve(label ? `${name}:${label}` : version ? `${name}@${version}` : name)));
      return true;
    }
    if (action === "history") {
      if (!reading) throw new WebRequestError("Use GET to read the history.", 405);
      const history = store.history(name); const summary = store.summary(name);
      json(res, 200, {
        name, current: summary.current ?? null, recorded: summary.recorded, problems: summary.problems ?? [], labels: history.labels, skippedLines: history.skippedLines,
        versions: [...history.versions].reverse().map(v => ({ version: v.version, at: v.at, ...(v.by ? { by: v.by } : {}), ...(v.description ? { description: v.description } : {}), labels: Object.entries(history.labels).filter(([, x]) => x === v.version).map(([l]) => l).sort() })),
        events: [...history.events].reverse().filter(e => e.type === "label"),
      });
      return true;
    }
    if (action === "diff") {
      if (!reading) throw new WebRequestError("Use GET to compare versions.", 405);
      const ref = (value: string | null): string => (!value || value === "current" ? name : /^[0-9a-f]{4,64}$/.test(value) ? `${name}@${value}` : `${name}:${value}`);
      const before = store.resolve(ref(url.searchParams.get("a"))); const after = store.resolve(ref(url.searchParams.get("b")));
      json(res, 200, { before: view(before), after: view(after), ...diffPrompts(before.content, after.content) });
      return true;
    }
    if (action === "results") {
      if (!reading) throw new WebRequestError("Use GET to read results.", 405);
      json(res, 200, { name, ...results(context, url, name) });
      return true;
    }
    if (method !== "POST") throw new WebRequestError("Use POST.", 405);
    if (action === "commit") { json(res, 200, { name, ...store.commit(name, by) }); return true; }
    const body = await readJsonObject<{ label: unknown; version: unknown }>(req, MAX_BODY);
    if (typeof body.label !== "string") throw new WebRequestError("label must be text.", 400);
    if (action === "labels") {
      if (typeof body.version !== "string") throw new WebRequestError("version must be a version or 'current'.", 400);
      json(res, 200, { name, label: body.label, ...store.setLabel(name, body.version, body.label, by) });
      return true;
    }
    json(res, 200, { name, label: body.label, ...store.rollback(name, body.label, by) });
    return true;
  } catch (error) {
    if (error instanceof PromptStoreError) { json(res, error.status, { error: error.message }); return true; }
    if (error instanceof PromptError) { json(res, 422, { error: error.problems.join("\n"), problems: error.problems }); return true; }
    throw error;
  }
}
