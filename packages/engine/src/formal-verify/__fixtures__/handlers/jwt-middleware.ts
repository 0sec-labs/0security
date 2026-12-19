/** Case 2 — Auth / JWT / route-middleware precedence. */
export interface JwtRequest {
  path: string;
  hasRoleClaim: boolean;
  roleClaim: string;
}

/** Vulnerable: any role claim + /admin prefix is enough. */
export function allowAdminVulnerable(req: JwtRequest): boolean {
  return req.hasRoleClaim && req.path.startsWith("/admin");
}

/** Patched: requires role claim === "admin". */
export function allowAdminPatched(req: JwtRequest): boolean {
  return req.hasRoleClaim && req.roleClaim === "admin" && req.path.startsWith("/admin");
}
