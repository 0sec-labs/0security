// Delete routes of the shared findings server:
//   DELETE /api/findings/<id>              one ingested finding (its whole family in that repository)
//   DELETE /api/findings?repo=owner/name   every finding and upload record the server holds for one repository
// The browser console uses these; only the owner (the settings.write permission) may. Automation uses the same two routes
// under /api/v1/findings with an `admin:findings` API key, which an owner creates. Every delete writes an audit row. An account limited to some
// repositories gets 404 for a finding or repository outside its scope, the same answer as for one that does not exist.
// Deleting stays possible after a license expires (stored data is the customer's); without any license there is nothing to delete.
import { RECORD_LOADS, runOnRecord, type osecDB, type RecordLoad } from "@0/engine/storage";
import { FindingsAccessError } from "./findings-access-tokens.js";
import { findingsServiceFor, sharedFindings } from "./findings-service.js";
import { scopeFilterFor } from "./findings-scope.js";
import { audit } from "./audit.js";
import type { TeamIdentity } from "./team-auth.js";
import { canDeleteFindings, canReadFindingsServer, findingsServerMessage } from "../findings-server-bridge.js";

const FINDING_ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}(?:\/[A-Za-z0-9._-]{1,100}){1,2}$/;

export type FindingsDeleteRoute = { kind: "finding"; id: string } | { kind: "repo" };

/**
 * The delete route this request names, or null. Only DELETE is matched; other methods keep their existing routes.
 * `prefix` is `/api/findings` for the browser console and `/api/v1/findings` for an `admin:findings` API key.
 */
export function parseFindingsDeletePath(method: string, pathname: string, prefix: "/api/findings" | "/api/v1/findings" = "/api/findings"): FindingsDeleteRoute | null {
  if (method !== "DELETE") return null;
  if (pathname === prefix) return { kind: "repo" };
  if (!pathname.startsWith(`${prefix}/`)) return null;
  const match = /^([^/]+)$/.exec(pathname.slice(prefix.length + 1));
  if (!match || match[1] === "export") return null;
  try { return { kind: "finding", id: decodeURIComponent(match[1]!) }; } catch { return { kind: "finding", id: "" }; }
}

export interface FindingsDeleteContext {
  dbPath: string | undefined;
  /** The signed-in account, or null for the single-user console without team sign-in and for an `admin:findings` API key. */
  account: TeamIdentity | null;
  /** Who to name in the audit row. */
  actor: string;
}

/**
 * Run a findings-server write on the database one server writes, or with replicas on the shared record as one writer:
 * what it deletes leaves a tombstone there, so no replica publishes those rows again.
 */
async function writeFindings<T>(dbPath: string | undefined, load: RecordLoad, op: (db: osecDB) => T): Promise<T> {
  const record = sharedFindings();
  if (record) return runOnRecord(record.store, load, op);
  return findingsServiceFor(dbPath).sources().sources[0]!.withDatabase("write", op);
}

export async function handleFindingsDeleteRequest(url: URL, route: FindingsDeleteRoute, context: FindingsDeleteContext): Promise<{ status: number; data: unknown }> {
  if (!canReadFindingsServer()) throw new FindingsAccessError(findingsServerMessage(), 403);
  if (!canDeleteFindings(context.account)) throw new FindingsAccessError("Only workspace owners can delete findings from the findings server.", 403);
  const inScope = scopeFilterFor(context.account) ?? (() => true);

  if (route.kind === "finding") {
    if (url.search) throw new FindingsAccessError("Deleting one finding takes no query parameters.");
    if (!FINDING_ID.test(route.id)) throw new FindingsAccessError("Invalid finding ID.");
    const removed = await writeFindings(context.dbPath, RECORD_LOADS.family(route.id), db => {
      const ref = db.ingestedFinding(route.id);
      if (!ref || !inScope(ref.repo)) return null;
      return db.deleteIngestedFinding(route.id);
    });
    if (!removed) throw new FindingsAccessError("Finding not found.", 404);
    // The row id is not kept: the audit scrubber treats long ids as secret-like. The fingerprint names the family.
    audit({ actor: context.actor, action: "findings.delete", subject: removed.repo, outcome: "ok", detail: { kind: "finding", fingerprint: removed.fingerprint, repo: removed.repo, count: removed.findings } });
    return { status: 200, data: { deleted: { kind: "finding", id: route.id, fingerprint: removed.fingerprint, repo: removed.repo, findings: removed.findings } } };
  }

  const keys = [...url.searchParams.keys()];
  const repo = url.searchParams.get("repo") ?? "";
  if (keys.length !== 1 || keys[0] !== "repo" || !REPO.test(repo)) throw new FindingsAccessError("Name one repository with ?repo=owner/name.");
  if (!inScope(repo)) throw new FindingsAccessError("Repository not found.", 404);
  const removed = await writeFindings(context.dbPath, RECORD_LOADS.deleteRepo(repo), db => db.deleteIngestedRepo(repo));
  if (removed.findings === 0 && removed.uploads === 0) throw new FindingsAccessError("Repository not found.", 404);
  audit({ actor: context.actor, action: "findings.delete", subject: repo, outcome: "ok", detail: { kind: "repo", repo, count: removed.findings } });
  return { status: 200, data: { deleted: { kind: "repo", repo, ...removed } } };
}

/**
 * The delete routes for an `admin:findings` API key (`DELETE /api/v1/findings/<id>` and `DELETE /api/v1/findings?repo=`), or
 * undefined when the request is not one. `authenticate()` already refused these routes to read and write keys, and other routes
 * to this key. The rules are the owner's in the console: a key is the workspace's, so it is not limited to some repositories.
 */
export async function handleFindingsApiDelete(method: string, url: URL, credential: { name: string; scopes: readonly string[] }, dbPath: string | undefined): Promise<{ status: number; data: unknown } | undefined> {
  if (credential.scopes[0] !== "admin:findings") return undefined;
  const route = parseFindingsDeletePath(method, url.pathname, "/api/v1/findings");
  if (!route) return undefined;
  return handleFindingsDeleteRequest(url, route, { dbPath, account: null, actor: `findings API key ${credential.name}` });
}

/** Run the retention job once: remove ingested findings last seen before the cutoff. Writes an audit row when it removed anything. */
export async function pruneFindingsServer(dbPath: string | undefined, days: number, cutoffMs: number): Promise<{ findings: number; families: number; uploads: number }> {
  const removed = await writeFindings(dbPath, RECORD_LOADS.prune(), db => db.pruneIngestedFindings(cutoffMs));
  if (removed.findings > 0 || removed.uploads > 0) {
    audit({ actor: "retention", action: "findings.prune", subject: `${days} days`, outcome: "ok", detail: { count: removed.findings, kind: "retention" } });
  }
  return removed;
}
