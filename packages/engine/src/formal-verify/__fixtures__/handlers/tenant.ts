/** Case 1 — Multi-tenant IDOR / RBAC. */
export type Role = "admin" | "member" | "guest";

export interface TenantRequest {
  role: Role;
  callerTenant: number;
  resourceTenant: number;
  scope: string;
}

/** Vulnerable: scope "*" bypasses tenant check for members. */
export function allowResourceVulnerable(req: TenantRequest): boolean {
  if (req.role === "admin") return true;
  if (req.resourceTenant === req.callerTenant) return true;
  if (req.role === "member" && req.scope === "*") return true;
  return false;
}

/** Patched: tenant must match unless admin. */
export function allowResourcePatched(req: TenantRequest): boolean {
  if (req.role === "admin") return true;
  return req.resourceTenant === req.callerTenant;
}
