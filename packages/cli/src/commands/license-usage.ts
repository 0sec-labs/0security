// Active developers for the yearly true-up: distinct commit authors in a time window across repositories.
// Reads local git history only. No network, no license key, no server.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";

export const DEFAULT_WINDOW_DAYS = 90;
export const MAX_WINDOW_DAYS = 3650;
/** Mixed into every email before hashing. Public on purpose: it separates this report from other hashes of the same address; it is not a secret. */
export const EMAIL_HASH_SALT = "0security-license-usage-v1:";
const GIT_TIMEOUT_MS = 120_000;

/**
 * Authors that are automation, not developers. A name or the local part of an email (the part before `@`,
 * without a `12345+` prefix and a `[bot]` suffix) that equals one of these, lower-cased, is excluded. Anything ending in
 * `[bot]` is excluded too. `--exclude <glob>` adds more.
 */
export const BOT_AUTHORS: readonly string[] = [
  "dependabot", "dependabot-preview", "renovate", "renovate-bot", "github-actions", "github-action",
  "greenkeeper", "snyk-bot", "pre-commit-ci", "mergify", "imgbot", "allcontributors", "semantic-release-bot",
  "release-please", "web-flow", "copilot", "copilot-swe-agent", "azure-pipelines", "gitlab-ci",
];

export interface RepoUsage {
  path: string;
  name: string;
  /** Distinct humans, by normalized email, after the bot filter. */
  developers: number;
  /** Commits in the window that were counted (merge commits and bots are not). */
  commits: number;
  /** Distinct bot authors that were left out. */
  botsExcluded: number;
  shallow: boolean;
  empty: boolean;
  warnings: string[];
  /** Normalized emails, sorted. Not part of the default export. */
  emails: string[];
}

export interface UsageReport {
  windowDays: number;
  since: string;
  until: string;
  repositories: RepoUsage[];
  /** Distinct developers across all repositories. */
  totalDevelopers: number;
  totalEmails: string[];
  warnings: string[];
}

export interface UsageOptions {
  days?: number;
  now?: Date;
  exclude?: readonly string[];
  /** Replaceable in tests. */
  runGit?: GitRunner;
}

export type GitRunner = (cwd: string, args: readonly string[], onLine?: (line: string) => void) => Promise<{ code: number; stdout: string; stderr: string }>;

const globToRegExp = (glob: string): RegExp => new RegExp(`^${glob.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** `Jo.Dev@Example.com` and `jo.dev@example.com` are one person; so are GitHub's two noreply forms. */
export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const noreply = /^\d+\+(.+@users\.noreply\.github\.com)$/.exec(email);
  return noreply ? noreply[1]! : email;
}

export function hashEmail(email: string): string {
  return createHash("sha256").update(EMAIL_HASH_SALT + normalizeEmail(email)).digest("hex");
}

function botKey(value: string): string {
  return value.trim().toLowerCase().replace(/^\d+\+/, "").replace(/\[bot\]$/, "");
}

export function isBot(name: string, email: string, extra: readonly RegExp[] = []): boolean {
  const lowerName = name.trim().toLowerCase();
  const local = normalizeEmail(email).split("@")[0] ?? "";
  if (lowerName.endsWith("[bot]") || local.endsWith("[bot]")) return true;
  const keys = [botKey(lowerName), botKey(local)];
  if (keys.some(key => BOT_AUTHORS.includes(key))) return true;
  return extra.some(pattern => pattern.test(normalizeEmail(email)) || pattern.test(lowerName));
}

/**
 * The repositories counted are folders the command is pointed at, whose own .git/config is not trusted: with
 * `log.showSignature` on, `git log` runs the repository's `gpg.program` for every signed commit, so it is switched off
 * on the command line (which outranks the repository), along with the base overrides every untrusted checkout gets.
 */
const UNTRUSTED_LOG_CONFIG: readonly string[] = [...UNTRUSTED_GIT_BASE_CONFIG, "-c", "log.showSignature=false"];

export const spawnGit: GitRunner = (cwd, args, onLine) => new Promise((resolveRun, reject) => {
  const child = spawn("git", [...UNTRUSTED_LOG_CONFIG, ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = ""; let pending = "";
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`git did not finish within ${GIT_TIMEOUT_MS / 1000}s in ${cwd}`)); }, GIT_TIMEOUT_MS);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (!onLine) { if (stdout.length < 1_000_000) stdout += chunk; return; }
    pending += chunk;
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) { onLine(pending.slice(0, at)); pending = pending.slice(at + 1); }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 20_000) stderr += chunk; });
  child.on("error", error => { clearTimeout(timer); reject(error.message.includes("ENOENT") ? new Error("git is not installed or not on PATH.") : error); });
  child.on("close", code => { clearTimeout(timer); if (onLine && pending) onLine(pending); resolveRun({ code: code ?? 1, stdout, stderr }); });
});

/** Distinct developers of one repository in the window. Streams `git log`, so memory depends on the number of authors, not commits. */
export async function repositoryUsage(path: string, sinceEpoch: number, untilEpoch: number, options: UsageOptions = {}): Promise<RepoUsage> {
  const git = options.runGit ?? spawnGit;
  const extra = (options.exclude ?? []).map(globToRegExp);
  const top = await git(path, ["rev-parse", "--git-dir"]);
  if (top.code !== 0) throw new Error(`${path} is not a git repository.`);
  const warnings: string[] = [];
  const shallow = (await git(path, ["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
  if (shallow) warnings.push("shallow clone: history before the shallow boundary is missing, so the count can be too low. Run `git fetch --shallow-since=<date>` (needs the network) or point at a full clone.");
  const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const refs = (await git(path, ["for-each-ref", "--count=1", "--format=%(refname)"])).stdout.trim();
  const empty = head.code !== 0 && !refs;
  const emails = new Set<string>(); const bots = new Set<string>();
  let commits = 0; let unattributed = 0;
  if (!empty) {
    // %aN/%aE apply .mailmap. Merge commits are skipped: the author of a merge did not write the change.
    const log = await git(path, ["log", "--all", "--no-merges", `--since=${sinceEpoch}`, `--until=${untilEpoch}`, "--format=%aE%x09%aN"], line => {
      const tab = line.indexOf("\t");
      const rawEmail = tab < 0 ? line : line.slice(0, tab);
      const name = tab < 0 ? "" : line.slice(tab + 1);
      const email = normalizeEmail(rawEmail);
      if (!email.includes("@")) { unattributed += 1; return; }
      if (isBot(name, email, extra)) { bots.add(email); return; }
      commits += 1;
      emails.add(email);
    });
    if (log.code !== 0) throw new Error(`git log failed in ${path}: ${log.stderr.trim().split("\n")[0] ?? "unknown error"}`);
  }
  if (unattributed) warnings.push(`${unattributed} commit${unattributed === 1 ? "" : "s"} without a usable author email ${unattributed === 1 ? "was" : "were"} not counted.`);
  return { path, name: basename(path), developers: emails.size, commits, botsExcluded: bots.size, shallow, empty, warnings, emails: [...emails].sort() };
}

/** Counts across repositories; the total is de-duplicated by normalized email. */
export async function collectUsage(paths: readonly string[], options: UsageOptions = {}): Promise<UsageReport> {
  const days = options.days ?? DEFAULT_WINDOW_DAYS;
  const now = options.now ?? new Date();
  const untilEpoch = Math.floor(now.getTime() / 1000);
  const sinceEpoch = untilEpoch - days * 86_400;
  const seen = new Set<string>(); const unique: string[] = [];
  for (const raw of paths) {
    const full = resolve(raw);
    let real = full;
    try { real = realpathSync(full); } catch { /* reported by repositoryUsage */ }
    if (seen.has(real)) continue;
    seen.add(real); unique.push(full);
  }
  const repositories: RepoUsage[] = [];
  for (const path of unique) repositories.push(await repositoryUsage(path, sinceEpoch, untilEpoch, options));
  const all = new Set(repositories.flatMap(repo => repo.emails));
  const warnings = repositories.flatMap(repo => repo.warnings.map(text => `${repo.name}: ${text}`));
  return { windowDays: days, since: new Date(sinceEpoch * 1000).toISOString(), until: now.toISOString(), repositories, totalDevelopers: all.size, totalEmails: [...all].sort(), warnings };
}

/** The export: counts and salted hashes. Emails only when `showEmails`. */
export function exportReport(report: UsageReport, showEmails: boolean): Record<string, unknown> {
  const people = (emails: readonly string[]) => emails.map(email => showEmails ? { email, id: hashEmail(email) } : { id: hashEmail(email) });
  return {
    windowDays: report.windowDays, since: report.since, until: report.until,
    identity: showEmails ? "normalized author email (shown)" : "sha256 of the normalized author email with a fixed salt",
    hashSalt: EMAIL_HASH_SALT,
    totalDevelopers: report.totalDevelopers,
    developers: people(report.totalEmails),
    repositories: report.repositories.map(repo => ({ path: repo.path, name: repo.name, activeDevelopers: repo.developers, commits: repo.commits, botsExcluded: repo.botsExcluded, shallow: repo.shallow, empty: repo.empty, developers: people(repo.emails) })),
    warnings: report.warnings,
  };
}
