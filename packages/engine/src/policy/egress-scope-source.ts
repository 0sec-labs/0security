/**
 * Where a declared bash network scope comes from, besides `ToolContext.egressScope`.
 *
 * - `ZERO_EGRESS_SCOPE=a.test,10.0.0.0/8` or `ZERO_EGRESS_SCOPE_FILE=scope.txt` (one host per line, parsed by `parseScopeFile`):
 *   an explicit declaration, so the proxy runs strict.
 * - With `ZERO_EGRESS_PROXY=strict` and no declaration, the scan target's own host (URL, host or host:port) is the scope.
 * - A plain folder scan declares nothing, so it stays on the floor.
 *
 * A scope file that cannot be read or parsed is reported in `warning` and ignored; it never fails the run.
 */
import { readFileSync, statSync } from "node:fs";
import { parseScopeFile } from "./scoped-target.js";

const MAX_SCOPE_BYTES = 64 * 1024;

export interface DeclaredEgressScope { scope: string[]; source: "context" | "env" | "target" | "none"; warning?: string }

export function resolveDeclaredEgressScope(input: { contextScope?: readonly string[]; targetEntry?: string; env: NodeJS.ProcessEnv }): DeclaredEgressScope {
  const { env } = input;
  if (input.contextScope?.length) return { scope: [...input.contextScope], source: "context" };
  const fromList = (env.ZERO_EGRESS_SCOPE ?? "").split(",").map(entry => entry.trim()).filter(Boolean);
  let warning: string | undefined;
  const file = (env.ZERO_EGRESS_SCOPE_FILE ?? "").trim();
  const fromFile: string[] = [];
  if (file) {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_SCOPE_BYTES) throw new Error("not a regular file of at most 64 KB");
      fromFile.push(...parseScopeFile(readFileSync(file, "utf8")));
    } catch (error) { warning = `ZERO_EGRESS_SCOPE_FILE ignored: ${error instanceof Error ? error.message : String(error)}`; }
  }
  const explicit = [...fromList, ...fromFile];
  if (explicit.length) return { scope: explicit, source: "env", ...(warning ? { warning } : {}) };
  if ((env.ZERO_EGRESS_PROXY ?? "").trim().toLowerCase() === "strict" && input.targetEntry) return { scope: [input.targetEntry], source: "target", ...(warning ? { warning } : {}) };
  return { scope: [], source: "none", ...(warning ? { warning } : {}) };
}
