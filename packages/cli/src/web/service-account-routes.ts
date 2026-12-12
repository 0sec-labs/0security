/**
 * HTTP side of service accounts (see service-accounts.ts).
 *
 * 1. Requests that carry a service-account key (`Authorization: Bearer 0_sa_...`). They never get a browser session, the
 *    control token or the engine bearer: they reach only the short list of CI routes below, and only when the account's
 *    role grants the route's permission in the permission table (enterprise/src/rbac/routes.ts). Every use, allowed or
 *    refused, is written to the audit log with the account and the route.
 * 2. Management at /api/team/service-accounts for a signed-in account with users.manage:
 *
 *   GET    /api/team/service-accounts                      list (secrets are never shown)
 *   POST   /api/team/service-accounts                      { name, role?, teams?, expiresAt? } -> 201 { account, keyId, token }
 *   POST   /api/team/service-accounts/:id/rotate           { expiresAt?, graceHours? } -> 201 { account, keyId, token }
 *   DELETE /api/team/service-accounts/:id                  revoke the account and all its keys
 *   DELETE /api/team/service-accounts/:id/keys/:keyId      revoke one key
 *
 * Both need the rbac license feature, because a service account is a role assignment.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { decideRoute, hasFeature } from "../enterprise-bridge.js";
import { audit } from "./audit.js";
import { json } from "./dashboard-http.js";
import { ServiceAccountError, type ServiceAccountPolicy, type ServiceAccountPrincipal, type ServiceAccountStore } from "./service-accounts.js";
import type { TeamIdentity } from "./team-auth.js";

const READ = ["GET", "HEAD"] as const;
/** Every route a service-account key can reach. Anything else answers 403 whatever the account's role grants. */
export const SERVICE_ACCOUNT_ROUTES: readonly { methods: readonly string[]; pattern: RegExp }[] = [
  { methods: READ, pattern: /^\/api\/redteam\/(?:jobs|runs|model-scans|teams)$/ },
  { methods: READ, pattern: /^\/api\/redteam\/jobs\/[^/]+(?:\/events)?$/ },
  { methods: READ, pattern: /^\/api\/redteam\/runs\/[^/]+(?:\/export)?$/ },
  { methods: READ, pattern: /^\/api\/redteam\/model-scans\/[^/]+$/ },
  { methods: ["POST"], pattern: /^\/api\/redteam\/(?:jobs|model-scans|runs)$/ },
  { methods: ["POST"], pattern: /^\/api\/redteam\/jobs\/[^/]+\/cancel$/ },
];

export function serviceAccountRoute(method: string, pathname: string): boolean {
  return SERVICE_ACCOUNT_ROUTES.some(route => route.methods.includes(method) && route.pattern.test(pathname));
}

export const SERVICE_ACCOUNT_LICENSE_MESSAGE = "Service accounts need an enterprise license with role-based access control (rbac).";

export interface ServiceAccountApiDeps {
  /** Undefined without team sign-in: service accounts belong to a team workspace. */
  store: ServiceAccountStore | undefined;
  policy: ServiceAccountPolicy;
  /** Whether the license allows service accounts; the rbac feature by default. */
  licensed?: () => boolean;
  /** Answers an allowed request (the red-team routes, with the account's team limit). False when no route matched. */
  dispatch: (principal: ServiceAccountPrincipal) => Promise<boolean>;
}

const licensedOf = (deps: Pick<ServiceAccountApiDeps, "licensed">): boolean => (deps.licensed ?? (() => hasFeature("rbac")))();
const actorOf = (principal: ServiceAccountPrincipal): string => `service account ${principal.account.name} (${principal.account.id})`;

/**
 * Answers a request that carries a service-account key and returns true; returns false for any other request.
 * Throws ServiceAccountError (401/403) for a bad key, after writing the refusal to the audit log.
 */
export async function handleServiceAccountApiRequest(req: IncomingMessage, res: ServerResponse, url: URL, deps: ServiceAccountApiDeps): Promise<boolean> {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer 0_sa_")) return false;
  const method = req.method ?? "GET";
  const route = url.pathname;
  let principal: ServiceAccountPrincipal | null;
  try {
    if (!deps.store) throw new ServiceAccountError("Service accounts need team sign-in on this server.", 401);
    principal = deps.store.authenticate(req, url, deps.policy);
  } catch (error) {
    const status = error instanceof ServiceAccountError ? error.statusCode : 500;
    audit({ actor: "service account (unverified)", action: "access.service_account_key", subject: route, outcome: "denied", detail: { callerKind: "service-account", route, method, code: "invalid_key", status } });
    throw error;
  }
  if (!principal) return false;
  const { account } = principal;
  const detail = { callerKind: "service-account", id: account.id, name: account.name, role: account.role, route, method };
  const deny = (code: string, error: string): true => {
    audit({ actor: actorOf(principal!), action: `access.${code}`, subject: route, outcome: "denied", detail: { ...detail, code, status: 403 } });
    json(res, 403, { code, error });
    return true;
  };
  if (!licensedOf(deps)) return deny("license_required", SERVICE_ACCOUNT_LICENSE_MESSAGE);
  if (!serviceAccountRoute(method, route)) return deny("service_account_route", "Service accounts can only start, watch and cancel red-team jobs and model scans, upload runs and read results.");
  const decision = decideRoute(principal.permissions, method, route);
  if (!decision.allowed) return deny("forbidden", decision.code === "forbidden" ? `The ${account.role} role does not include the ${decision.permission} permission.` : "This route has no permission rule and is refused.");
  audit({ actor: actorOf(principal), action: "service-account.use", subject: route, detail: { ...detail, status: 200 } });
  if (!(await deps.dispatch(principal))) json(res, 404, { error: "Not found" });
  return true;
}

/** /api/team/service-accounts for a signed-in account that can manage users. Undefined for other paths. */
export async function handleServiceAccountAdminRequest(
  req: IncomingMessage, url: URL, actor: TeamIdentity | null, deps: Omit<ServiceAccountApiDeps, "dispatch">, readBody: () => Promise<unknown>,
): Promise<{ status: number; data: unknown } | undefined> {
  const match = /^\/api\/team\/service-accounts(?:\/([a-f0-9-]{36})(?:\/(rotate|keys\/([a-f0-9-]{36})))?)?$/.exec(url.pathname);
  if (!match) return;
  if (!deps.store) throw new ServiceAccountError("Service accounts need team sign-in on this server.", 404);
  if (!actor) throw new ServiceAccountError("Sign in to this workspace.", 401);
  if (!actor.permissions.includes("users.manage")) throw new ServiceAccountError("Managing service accounts needs the users.manage permission.", 403);
  if (!licensedOf(deps)) throw new ServiceAccountError(SERVICE_ACCOUNT_LICENSE_MESSAGE, 403);
  const store = deps.store;
  const method = req.method ?? "GET";
  const [, id, sub, keyId] = match;
  const who = `operator ${actor.displayName} (browser)`;
  const record = (action: string, account: { id: string; name: string; role: string }, extra: Record<string, unknown> = {}) =>
    audit({ actor: who, action, subject: `service account ${account.name}`, detail: { id: account.id, name: account.name, role: account.role, ...extra } });

  if (!id && (method === "GET" || method === "HEAD")) return { status: 200, data: { accounts: store.list() } };
  if (!id && method === "POST") {
    const created = store.create(await readBody(), actor.userId, deps.policy);
    record("service-account.create", created.account, { expires: created.account.keys[0]?.expiresAt ?? "never" });
    return { status: 201, data: created };
  }
  if (id && sub === "rotate" && method === "POST") {
    const rotated = store.rotate(id, await readBody());
    record("service-account.rotate", rotated.account, { expires: rotated.account.keys.at(-1)?.expiresAt ?? "never" });
    return { status: 201, data: rotated };
  }
  if (id && !sub && method === "DELETE") {
    const account = store.revoke(id);
    record("service-account.revoke", account);
    return { status: 200, data: { account } };
  }
  if (id && keyId && method === "DELETE") {
    const account = store.revokeKey(id, keyId);
    record("service-account.key.revoke", account, { key: keyId });
    return { status: 200, data: { account } };
  }
  throw new ServiceAccountError("Method not allowed.", 405);
}
