// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { describe, expect, it } from "vitest";
import { BUILT_IN_ROLES, PERMISSIONS, decideRoute, nearestBuiltInRole, repoMatches, repoOfTarget, resolveRoles, roleFromGroups, routePermission, scopePatterns, targetFilter } from "./index.js";

describe("roles", () => {
  it("has the three free roles and three new ones", () => {
    expect(Object.keys(BUILT_IN_ROLES)).toEqual(["owner", "editor", "viewer", "triager", "auditor", "scanner"]);
    expect(BUILT_IN_ROLES.owner!.permissions).toEqual([...PERMISSIONS]);
    expect(BUILT_IN_ROLES.auditor!.permissions).toEqual(["findings.read", "audit.read"]);
    expect(BUILT_IN_ROLES.triager!.permissions).toContain("findings.triage");
    expect(BUILT_IN_ROLES.triager!.permissions).not.toContain("threads.run");
  });

  it("adds custom roles and refuses bad ones", () => {
    const roles = resolveRoles({ "payments-lead": { permissions: ["findings.read", "findings.triage"], scope: { repos: ["acme/pay-*"] } } });
    expect(roles.get("payments-lead")).toEqual({ permissions: ["findings.read", "findings.triage"], scope: { repos: ["acme/pay-*"] } });
    expect(() => resolveRoles({ owner: { permissions: [] } })).toThrow("built-in");
    expect(() => resolveRoles({ Bad: { permissions: [] } })).toThrow("valid role name");
    expect(() => resolveRoles({ ok: { permissions: ["root"] } })).toThrow("permissions must be");
    expect(() => resolveRoles({ ok: { permissions: [], extra: 1 } })).toThrow("unknown field");
    expect(() => resolveRoles({ ok: { permissions: [], scope: { repos: ["a b"] } } })).toThrow("repository patterns");
    expect(() => resolveRoles({ ok: { permissions: [], scope: { teams: [] } } })).toThrow("unknown scope field");
  });

  it("gives custom roles written before managed prompts the prompt permissions their older ones already allowed", () => {
    const roles = resolveRoles({ reader: { permissions: ["workspace.read"] }, worker: { permissions: ["workspace.read", "threads.run"] }, audit: { permissions: ["audit.read"] } });
    expect(roles.get("reader")!.permissions).toEqual(["workspace.read", "prompts.read"]);
    expect(roles.get("worker")!.permissions).toEqual(["workspace.read", "threads.run", "prompts.read", "prompts.write"]);
    expect(roles.get("audit")!.permissions).toEqual(["audit.read"]);
    expect(BUILT_IN_ROLES.viewer!.permissions).toContain("prompts.read");
    expect(BUILT_IN_ROLES.editor!.permissions).toContain("prompts.write");
    expect(BUILT_IN_ROLES.auditor!.permissions).not.toContain("prompts.read");
  });
  it("maps any permission set to the nearest free role without raising it", () => {
    expect(nearestBuiltInRole(BUILT_IN_ROLES.owner!.permissions)).toBe("owner");
    expect(nearestBuiltInRole(BUILT_IN_ROLES.editor!.permissions)).toBe("editor");
    expect(nearestBuiltInRole(BUILT_IN_ROLES.triager!.permissions)).toBe("viewer");
    expect(nearestBuiltInRole(BUILT_IN_ROLES.auditor!.permissions)).toBe("viewer");
    expect(nearestBuiltInRole(["users.manage", "audit.read"])).toBe("viewer");
    expect(nearestBuiltInRole(BUILT_IN_ROLES.scanner!.permissions)).toBe("viewer");
  });

  it("gives a custom role with settings.write the red-team run permissions it had before they existed", () => {
    expect(resolveRoles({ ops: { permissions: ["settings.write"] } }).get("ops")!.permissions).toEqual(["settings.write", "redteam.run", "runs.upload"]);
    expect(resolveRoles({ ci: { permissions: ["redteam.run"] } }).get("ci")!.permissions).toEqual(["redteam.run"]);
  });
});

describe("scope", () => {
  it("finds the repository of a target", () => {
    expect(repoOfTarget("https://github.com/Acme/Pay-API.git")).toBe("acme/pay-api");
    expect(repoOfTarget("git@github.com:acme/web.git")).toBe("acme/web");
    expect(repoOfTarget("acme/web")).toBe("acme/web");
    expect(repoOfTarget("/home/me/web")).toBeNull();
    expect(repoOfTarget("./acme/web")).toBeNull();
    expect(repoOfTarget("https://example.com/acme/web")).toBeNull();
  });

  it("matches patterns within one path part", () => {
    expect(repoMatches("acme/pay-api", ["acme/pay-*"])).toBe(true);
    expect(repoMatches("acme/web", ["acme/pay-*"])).toBe(false);
    expect(repoMatches("acme/web", ["acme"])).toBe(true);
    expect(repoMatches("acme/web", ["other/*"])).toBe(false);
    expect(repoMatches("acme/a/b", ["acme/*"])).toBe(false);
  });

  it("expands business units and treats a missing scope as unrestricted", () => {
    expect(scopePatterns(undefined, {})).toBeNull();
    expect(scopePatterns({}, {})).toBeNull();
    expect(scopePatterns({ repos: ["a/b"], businessUnits: ["pay", "none"] }, { pay: ["acme/pay-*"] })).toEqual(["a/b", "acme/pay-*"]);
    expect(scopePatterns({ businessUnits: ["none"] }, {})).toEqual([]);
    expect(targetFilter(null)).toBeUndefined();
    const only = targetFilter(["acme/pay-*"])!;
    expect(only("https://github.com/acme/pay-api")).toBe(true);
    expect(only("https://github.com/acme/web")).toBe(false);
    expect(only("/local/path")).toBe(false);
    expect(targetFilter([])!("acme/web")).toBe(false);
  });
});

describe("groups", () => {
  it("picks the first mapping entry the user is in", () => {
    const mapping = { admins: "owner", triage: "triager", everyone: "viewer" };
    expect(roleFromGroups(["everyone", "triage"], mapping)).toBe("triager");
    expect(roleFromGroups("admins", mapping)).toBe("owner");
    expect(roleFromGroups(["nobody"], mapping)).toBeNull();
    expect(roleFromGroups(undefined, mapping)).toBeNull();
    expect(roleFromGroups(["admins"], undefined)).toBeNull();
    expect(roleFromGroups([1, { admins: true }], mapping)).toBeNull();
  });
});

describe("routes", () => {
  it("names a permission for known routes and refuses unknown ones", () => {
    expect(routePermission("GET", "/api/console/audit-log")).toBe("audit.read");
    expect(routePermission("GET", "/api/dashboard")).toBe("findings.read");
    expect(routePermission("POST", "/api/finding-family/abc/triage")).toBe("findings.triage");
    // Deleting from the findings server is the owner's; impact notes on a finding stay triage.
    expect(routePermission("DELETE", "/api/findings/fx-abc")).toBe("settings.write");
    expect(routePermission("DELETE", "/api/findings")).toBe("settings.write");
    expect(routePermission("DELETE", "/api/findings/fx-abc/impact-assessment")).toBe("findings.triage");
    expect(routePermission("GET", "/api/findings/export")).toBe("findings.read");
    expect(routePermission("POST", "/api/scans/scan-1/claim")).toBe("threads.run");
    expect(routePermission("POST", "/api/scans/scan-1/batches/2/result")).toBe("threads.run");
    expect(routePermission("POST", "/api/scans/scan-1")).toBeNull();
    expect(routePermission("PATCH", "/api/redteam/runs/20261201T000000Z-aaaaaaaa")).toBe("findings.triage");
    expect(routePermission("DELETE", "/api/redteam/runs/20261201T000000Z-aaaaaaaa")).toBe("findings.triage");
    expect(routePermission("POST", "/api/redteam/runs/import")).toBe("findings.triage");
    expect(routePermission("GET", "/api/redteam/runs/20261201T000000Z-aaaaaaaa")).toBe("workspace.read");
    expect(routePermission("POST", "/api/redteam/setup")).toBe("settings.write");
    expect(routePermission("PUT", "/api/redteam/datasets/regression")).toBe("prompts.write");
    expect(routePermission("POST", "/api/redteam/datasets/regression/from-result")).toBe("prompts.write");
    expect(routePermission("GET", "/api/redteam/datasets/regression")).toBe("workspace.read");
    expect(routePermission("POST", "/api/console/sessions")).toBe("threads.run");
    expect(routePermission("PATCH", "/api/console/settings")).toBe("settings.write");
    expect(routePermission("GET", "/api/console/settings")).toBe("workspace.read");
    expect(routePermission("GET", "/api/brand-new")).toBeNull();
    expect(routePermission("DELETE", "/api/console/brand-new")).toBeNull();
    expect(decideRoute(["workspace.read"], "GET", "/api/brand-new")).toEqual({ allowed: false, code: "no_permission_defined" });
    expect(decideRoute(["workspace.read"], "POST", "/api/console/sessions")).toEqual({ allowed: false, code: "forbidden", permission: "threads.run" });
    expect(decideRoute([], "GET", "/api/team/session")).toEqual({ allowed: true });
  });

  it("gives the auditor findings and the audit log and nothing else", () => {
    const auditor = BUILT_IN_ROLES.auditor!.permissions;
    expect(decideRoute(auditor, "GET", "/api/console/audit-log").allowed).toBe(true);
    expect(decideRoute(auditor, "GET", "/api/dashboard").allowed).toBe(true);
    expect(decideRoute(auditor, "GET", "/api/console/sessions").allowed).toBe(false);
    expect(decideRoute(auditor, "POST", "/api/finding-family/x/triage").allowed).toBe(false);
  });

  it("lets the scanner start red-team jobs and model scans and upload runs, but not reach admin routes", () => {
    const scanner = BUILT_IN_ROLES.scanner!.permissions;
    expect(decideRoute(scanner, "POST", "/api/redteam/jobs").allowed).toBe(true);
    expect(decideRoute(scanner, "POST", "/api/redteam/jobs/20261210T120000Z-0123abcd/cancel").allowed).toBe(true);
    expect(decideRoute(scanner, "GET", "/api/redteam/jobs/20261210T120000Z-0123abcd").allowed).toBe(true);
    expect(decideRoute(scanner, "POST", "/api/redteam/model-scans").allowed).toBe(true);
    expect(decideRoute(scanner, "POST", "/api/redteam/runs").allowed).toBe(true);
    for (const [method, path] of [["POST", "/api/redteam/setup"], ["DELETE", "/api/redteam/model-scans/x"], ["POST", "/api/redteam/model-scans/x/findings"], ["POST", "/api/findings-access"], ["PATCH", "/api/console/settings"], ["POST", "/api/control/reset"], ["GET", "/api/console/audit-log"], ["POST", "/api/console/sessions"]]) {
      expect(decideRoute(scanner, method!, path!).allowed).toBe(false);
    }
    // The owner keeps every red-team write; the editor still cannot start jobs.
    expect(decideRoute(BUILT_IN_ROLES.owner!.permissions, "POST", "/api/redteam/jobs").allowed).toBe(true);
    expect(decideRoute(BUILT_IN_ROLES.editor!.permissions, "POST", "/api/redteam/jobs").allowed).toBe(false);
  });
});


it("allows licensed owners to reach metrics handlers while refusing non-owner roles and unknown subroutes", () => {
  for (const [method, path] of [["GET", "/api/console/run-metrics"], ["HEAD", "/api/console/run-metrics"], ["POST", "/api/console/run-metrics/refresh-host"]]) {
    expect(decideRoute(BUILT_IN_ROLES.owner!.permissions, method!, path!)).toEqual({ allowed: true });
    for (const role of ["editor", "viewer", "triager", "auditor", "scanner"]) expect(decideRoute(BUILT_IN_ROLES[role]!.permissions, method!, path!).allowed).toBe(false);
  }
  expect(routePermission("POST", "/api/console/run-metrics")).toBeNull();
  expect(routePermission("GET", "/api/console/run-metrics/secrets")).toBeNull();
});
