// Every console API path the server code or the browser console names must have a permission rule, or a licensed
// server refuses it for every role (fail closed, but then the page is broken for everyone). The paths are read from
// the source, so a new route without a rule fails here instead of in a customer's workspace.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILT_IN_ROLES, decideRoute, routePermission } from "../enterprise-bridge.js";

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = [resolve(here, ".."), resolve(here, "../../../web/src")];

/** Paths that are not routes of their own: string prefixes the code joins onto, and anonymous signed endpoints. */
const NOT_A_ROUTE = new Set(["/api", "/api/console", "/api/console/...", "/api/console/x", "/api/team"]); // console/x: `/api/console/${area}`, governed by the area lists in routes.ts
const ANONYMOUS = [/^\/api\/webhooks\//]; // signature-checked before team sign-in; see signed-webhook.ts and github-webhook.ts

/** Route families the console writes to. Each must have a write rule, not only a read rule. */
const WRITE_FAMILIES = [
  "/api/console/sessions/x", "/api/console/workflow-definitions/x", "/api/console/settings", "/api/console/sentinels/x",
  "/api/skills/import", "/api/findings/x", "/api/redteam/jobs", "/api/redteam/reviews/x", "/api/redteam/datasets/x", "/api/redteam/proofs/x/fix", "/api/prompts/x", "/api/prompts/x/labels",
  "/api/team/users", "/api/control/reset-database", "/api/scans/x/claim", "/api/scans/x/batches/1/lease", "/api/scans/x/batches/1/result",
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (!/^(?:node_modules|dist|__fixtures__|__tests__)$/.test(name)) sourceFiles(path, out); }
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

function referencedPaths(): string[] {
  const paths = new Set<string>();
  for (const root of ROOTS) for (const file of sourceFiles(root)) {
    for (const match of readFileSync(file, "utf8").matchAll(/["'`](\/api\/[^"'`\s?#]*)/g)) {
      const path = match[1]!.replace(/\$\{[^}]*\}/g, "x").replace(/\$\{.*$/, "").replace(/\/+$/, "");
      if (!path || NOT_A_ROUTE.has(path) || /[a-z]x$/.test(path.split("/").pop() ?? "")) continue; // `${base}${query}` joins
      paths.add(path);
    }
  }
  return [...paths].sort();
}

describe("RBAC route coverage", () => {
  const paths = referencedPaths();

  it("finds the console's API paths in the source", () => {
    expect(paths.length).toBeGreaterThan(100);
    expect(paths).toContain("/api/redteam/runs");
  });

  it("every referenced path has a read rule (anonymous signed webhooks excepted)", () => {
    const uncovered = paths.filter(path => !ANONYMOUS.some(re => re.test(path)) && routePermission("GET", path) === null);
    // Paths that only accept writes are listed here with the reason; anything else is a missing rule.
    const writeOnly = new Set(["/api/console/run-metrics/refresh-host"]);
    expect(uncovered.filter(path => !writeOnly.has(path))).toEqual([]);
  });

  it("every route family the console writes to has a write rule", () => {
    expect(WRITE_FAMILIES.filter(path => routePermission("POST", path) === null)).toEqual([]);
  });

  it("prompts: viewers read, editors write, auditors neither", () => {
    const can = (role: string, method: string, path: string) => decideRoute(BUILT_IN_ROLES[role]!.permissions, method, path).allowed;
    expect(can("viewer", "GET", "/api/prompts/support-bot")).toBe(true);
    expect(can("viewer", "POST", "/api/prompts/support-bot")).toBe(false);
    expect(can("editor", "POST", "/api/prompts/support-bot/labels")).toBe(true);
    expect(can("triager", "GET", "/api/prompts")).toBe(true);
    expect(can("auditor", "GET", "/api/prompts")).toBe(false);
  });

  it("scan ledger: editors and owners run a `scan --join` worker, viewers do not", () => {
    const can = (role: string, path: string) => decideRoute(BUILT_IN_ROLES[role]!.permissions, "POST", path).allowed;
    for (const path of ["/api/scans/s1/claim", "/api/scans/s1/batches/0/lease", "/api/scans/s1/batches/0/result"]) {
      expect(routePermission("POST", path)).toBe("threads.run");
      expect(can("editor", path)).toBe(true);
      expect(can("owner", path)).toBe(true);
      expect(can("viewer", path)).toBe(false);
    }
  });
});
