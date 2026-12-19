/**
 * Where `0 findings fix` takes its fix policy from.
 *
 * The policy steers the model, so whoever writes it steers the fix. The repository being fixed is
 * not trusted: a policy file in it is read only when the operator passes --repo-policy.
 * Order: --policy <file> (any path, relative to the current directory), then the operator's own
 * state directory (~/.0/fix-policy.*), then, only with --repo-policy, the repository's file.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { isMap, parseDocument } from "yaml";
import { homeStateDir, type FixPolicy } from "@0/engine/shared";
import { UsageError } from "./output.js";
import { parsePullRequestConventions, type PullRequestConventions } from "./fix-conventions.js";
import { parseManifestChecks, type ManifestCheckRule } from "./fix-manifest.js";

const POLICY_BASENAMES = ["fix-policy.json", "fix-policy.yaml", "fix-policy.yml"];
/** Directories searched inside a repository, in order. */
const REPO_POLICY_DIRS = [".zero", "."];
/** The candidate names inside a repository (six: each basename in .zero/ and in the root). */
export const DEFAULT_FIX_POLICY_FILES = REPO_POLICY_DIRS.flatMap(dir => POLICY_BASENAMES.map(name => (dir === "." ? name : `${dir}/${name}`)));
export const MAX_POLICY_FILE_BYTES = 64 * 1024;

export interface FixPolicyOptions { policy?: string; repoPolicy?: boolean; retryPublication?: boolean }
interface FixPolicyDocument {
  policy: FixPolicy;
  /** Pull request settings (`pullRequest` key). Only ever set for the operator's own policy, never for a repository's. */
  conventions?: PullRequestConventions;
  manifestChecks?: ManifestCheckRule[];
  ignoredManifestChecks?: true;
}
export interface LoadedFixPolicy extends FixPolicyDocument {
  /** The file it came from, for the operator's log. */
  source: string;
  /** True when it came from the repository under fix, which is untrusted. */
  fromRepo: boolean;
}

export function parseFixPolicy(content: string, filename?: string): FixPolicy {
  return parseFixPolicyDocument(content, filename, false).policy;
}

/** Only the model policy is sent to the model. */
export function parseFixPolicyDocument(content: string, filename?: string, readManifestChecks = true): FixPolicyDocument {
  let raw: unknown;
  let ignoredManifestChecks = false;
  try {
    raw = JSON.parse(content);
  } catch {
    try {
      const doc = parseDocument(content, { schema: "core", merge: false });
      if (doc.errors.length) throw doc.errors[0];
      if (!readManifestChecks && isMap(doc.contents)) ignoredManifestChecks = doc.delete("manifestChecks");
      raw = doc.toJS();
    } catch (yamlErr) {
      throw new UsageError(`Failed to parse fix policy${filename ? ` from ${filename}` : ""}: ${(yamlErr as Error).message}`);
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`Fix policy${filename ? ` in ${filename}` : ""} must be an object with approvedLibraries, forbiddenPatterns, or rules.`);
  }
  const obj = raw as Record<string, unknown>;
  if (!readManifestChecks && Object.hasOwn(obj, "manifestChecks")) ignoredManifestChecks = true;
  const approvedLibraries = Array.isArray(obj.approvedLibraries) ? obj.approvedLibraries : undefined;
  const forbiddenPatterns = Array.isArray(obj.forbiddenPatterns) ? obj.forbiddenPatterns : undefined;
  const rules = Array.isArray(obj.rules) ? obj.rules.map(String) : undefined;
  const notes = typeof obj.notes === "string" ? obj.notes : undefined;
  const version = typeof obj.version === "number" ? obj.version : undefined;
  const conventions = obj.pullRequest === undefined ? undefined : parsePullRequestConventions(obj.pullRequest);
  const manifestChecks = readManifestChecks && Object.hasOwn(obj, "manifestChecks") ? parseManifestChecks(obj.manifestChecks) : undefined;
  return {
    policy: {
      ...(version !== undefined ? { version } : {}),
      ...(approvedLibraries ? { approvedLibraries: approvedLibraries as FixPolicy["approvedLibraries"] } : {}),
      ...(forbiddenPatterns ? { forbiddenPatterns: forbiddenPatterns as FixPolicy["forbiddenPatterns"] } : {}),
      ...(rules ? { rules } : {}),
      ...(notes ? { notes } : {}),
    },
    ...(conventions ? { conventions } : {}),
    ...(manifestChecks ? { manifestChecks } : {}),
    ...(ignoredManifestChecks ? { ignoredManifestChecks: true } : {}),
  };
}

function readPolicy(path: string, label: string, readManifestChecks: boolean): FixPolicyDocument {
  if (statSync(path).size > MAX_POLICY_FILE_BYTES) throw new UsageError(`Fix policy ${label} is larger than ${MAX_POLICY_FILE_BYTES / 1024} KiB.`);
  return parseFixPolicyDocument(readFileSync(path, "utf8"), label, readManifestChecks);
}

function firstExisting(dir: string, names: string[]): string | undefined {
  return names.map(name => join(dir, name)).find(path => existsSync(path));
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** `home` is the operator's home directory; only tests pass it. */
export function loadFixPolicyFile(repoRoot: string, options: FixPolicyOptions = {}, home?: string): LoadedFixPolicy | undefined {
  const own = options.policy ? resolve(options.policy) : firstExisting(homeStateDir(home), POLICY_BASENAMES);
  if (own) {
    if (options.policy && !existsSync(own)) throw new UsageError(`Fix policy file not found: ${options.policy}`);
    const path = realpathSync(own);
    const root = realpathSync(repoRoot);
    const readManifestChecks = !options.retryPublication && !within(repoRoot, own) && !within(root, own) && !within(root, path);
    return { ...readPolicy(path, options.policy ?? own, readManifestChecks), source: own, fromRepo: false };
  }
  if (options.repoPolicy) {
    const path = firstExisting(repoRoot, DEFAULT_FIX_POLICY_FILES);
    if (path) {
      // A symlink in the repository must not pull in a file from outside it (for example a credential).
      const inside = relative(realpathSync(repoRoot), realpathSync(path));
      if (inside.startsWith("..") || isAbsolute(inside)) throw new UsageError(`Fix policy ${path} points outside the repository.`);
      // A repository is untrusted: its pull request settings (labels, reviewers, branch names) are not applied.
      const { policy, ignoredManifestChecks } = readPolicy(path, path, false);
      return { policy, ...(ignoredManifestChecks ? { ignoredManifestChecks } : {}), source: path, fromRepo: true };
    }
  }
  return undefined;
}
