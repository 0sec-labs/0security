/**
 * Load a formal-verify target directory.
 *
 * A target may include `formal.verify.json` listing case ids from the built-in
 * catalog (and optional overrides). Without a manifest, all built-in cases run.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formalCasesById, BUILTIN_FORMAL_CASES } from "./cases.js";
import type { FormalCase } from "./types.js";

export interface FormalTargetManifest {
  schemaVersion: 1;
  /** Restrict to these built-in case ids. */
  cases?: string[];
  /** Default variant for handlers: vulnerable | patched. */
  variant?: string;
  title?: string;
}

export interface LoadedFormalTarget {
  targetDir: string;
  manifest?: FormalTargetManifest;
  cases: FormalCase[];
  variant?: string;
}

export function loadFormalTarget(targetPath: string, options?: { caseIds?: string[]; variant?: string }): LoadedFormalTarget {
  const targetDir = resolve(targetPath);
  const manifestPath = resolve(targetDir, "formal.verify.json");
  let manifest: FormalTargetManifest | undefined;
  if (existsSync(manifestPath)) {
    const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as FormalTargetManifest;
    if (raw.schemaVersion !== 1) throw new Error(`unsupported formal.verify.json schemaVersion: ${String(raw.schemaVersion)}`);
    manifest = raw;
  }
  const caseIds = options?.caseIds ?? manifest?.cases;
  const cases = caseIds?.length ? formalCasesById(caseIds) : BUILTIN_FORMAL_CASES;
  if (caseIds?.length && cases.length === 0) {
    throw new Error(`no formal cases matched: ${caseIds.join(", ")}`);
  }
  const variant = options?.variant ?? manifest?.variant;
  return { targetDir, ...(manifest ? { manifest } : {}), cases, ...(variant ? { variant } : {}) };
}
