import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_INVENTORY_LIMITS, untrustedGitConfig } from "@0/engine";
import { MAX_REVIEW_FILE_BYTES } from "./scan-review.js";

const exec = promisify(execFile);
export const MAX_PINNED_SOURCE_FILES = 40;
export const MAX_PINNED_SOURCE_BYTES = 64 * 1024;
/** Only an isolated file can exceed the ordinary aggregate limit, and inference still checks model context. */
export const MAX_PINNED_SINGLE_FILE_BYTES = MAX_REVIEW_FILE_BYTES;
export const MAX_ADVISORY_SOURCE_BYTES = 512 * 1024;

export function pinnedSourceByteLimit(fileCount: number): number {
  return fileCount === 1 ? MAX_PINNED_SINGLE_FILE_BYTES : MAX_PINNED_SOURCE_BYTES;
}
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface PinnedScanSource {
  head: string;
  base?: string;
  /** A captured worktree selection. Head identifies the baseline commit. */
  worktreeDigest?: string;
  files: readonly { path: string; content: string; baseRevision?: string }[];
}

export type ReviewSource = PinnedScanSource | { head?: never; base?: never; worktreeDigest: string; files: PinnedScanSource["files"] };

const decode = (value: Buffer): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);

function pinnedGit(folder: string) {
  const deadline = Date.now() + 10_000;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const env = { ...inherited, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };
  const selection = untrustedGitConfig(folder, args => execFileSync("git", args, {
    env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  }));
  const run = async (...args: string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Committed source capture timed out.");
    return (await exec("git", ["--literal-pathspecs", ...selection, ...args], {
      cwd: folder, env, timeout, maxBuffer: 2 * 1024 * 1024, encoding: "buffer",
    })).stdout;
  };
  const resolve = async (ref: string) => decode(await run("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)).trim();
  return { run, resolve };
}

export async function isGitSubdirectory(folder: string): Promise<boolean> {
  try { return Boolean(decode(await pinnedGit(folder).run("rev-parse", "--show-prefix")).trim()); }
  catch { return false; }
}

const worktreeStatus = async (run: ReturnType<typeof pinnedGit>["run"]): Promise<string> =>
  decode(await run("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"));

function unrelatedStatusEntry(entry: string, paths: readonly string[]): boolean {
  const path = entry.slice(3);
  return entry[2] === " " && path.length > 0
    && paths.every(selected => selected !== path && !selected.startsWith(`${path}/`) && !path.startsWith(`${selected}/`));
}

const changedSources = async (run: ReturnType<typeof pinnedGit>["run"], base: string, head: string): Promise<string[]> =>
  decode(await run("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", "--name-only", "--diff-filter=AM", "-z", base, head, "--")).split("\0").filter(Boolean);

/** Read the exact head only while a repository root is clean. */
export async function cleanPinnedHead(folder: string): Promise<string | undefined> {
  try {
    const { run, resolve } = pinnedGit(folder);
    if (decode(await run("rev-parse", "--show-prefix")).trim() || await worktreeStatus(run)) return;
    const head = await resolve("HEAD");
    return SHA.test(head) ? head : undefined;
  } catch { return undefined; }
}

/** Resolve the engine's ref and changed source paths before capturing either commit. */
export async function resolvePinnedSourceDiff(folder: string, ref: string, options: { allChanges?: boolean; onlyDeletions?: boolean; allowUnrelatedChanges?: boolean } = {}): Promise<{ head: string; base: string; paths: string[] } | undefined> {
  try {
    const { run, resolve } = pinnedGit(folder);
    if (decode(await run("rev-parse", "--show-prefix")).trim()) return;
    const before = await worktreeStatus(run);
    if (before && !options.allowUnrelatedChanges) return;
    const head = await resolve("HEAD");
    const base = await resolve(ref);
    if (!SHA.test(head) || !SHA.test(base)) return;
    const paths = options.allChanges || options.onlyDeletions
      ? decode(await run("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--name-only",
        ...(options.onlyDeletions ? ["--diff-filter=D"] : []), "-z", base, head, "--")).split("\0").filter(Boolean)
      : await changedSources(run, base, head);
    const statusMatches = (status: string) => status.split("\0").every(entry =>
      !entry || (options.allowUnrelatedChanges && unrelatedStatusEntry(entry, paths)));
    if (!statusMatches(before) || head !== await resolve("HEAD") || base !== await resolve(ref)
      || !statusMatches(await worktreeStatus(run))) return;
    return { head, base, paths };
  } catch { return undefined; }
}

/** Identify regular-file executable-bit changes whose committed blobs are identical. */
export async function pinnedPermissionOnlyPaths(folder: string, base: string, head: string): Promise<Set<string>> {
  if (!SHA.test(base) || !SHA.test(head)) throw new Error("Expected pinned PR revisions.");
  const { run } = pinnedGit(folder);
  const entries = decode(await run("diff", "--raw", "--no-abbrev", "-z", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--ignore-submodules=none", "--diff-filter=M", base, head, "--")).split("\0");
  const paths = new Set<string>();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const mode = /^:(100(?:644|755)) (100(?:644|755)) ([a-f0-9]+) ([a-f0-9]+) M$/.exec(entries[i]!);
    if (mode && mode[1] !== mode[2] && mode[3] === mode[4]) paths.add(entries[i + 1]!);
  }
  return paths;
}

/** Read sizes, without returning file contents, for regular blobs at a pinned commit. */
export async function pinnedCommitFileSizes(folder: string, commit: string, paths?: ReadonlySet<string>): Promise<ReadonlyMap<string, number>> {
  if (!SHA.test(commit)) throw new Error("Expected a pinned commit.");
  const { run } = pinnedGit(folder);
  const result = new Map<string, number>();
  const selected = paths ? [...paths] : [];
  const groupSize = 100;
  for (let offset = 0; offset < (paths ? selected.length : 1); offset += groupSize) {
    for (const entry of decode(await run("ls-tree", "-r", "-l", "-z", commit, "--", ...selected.slice(offset, offset + groupSize))).split("\0")) {
      const delimiter = entry.indexOf("\t");
      if (delimiter === -1) continue;
      const path = entry.slice(delimiter + 1);
      if (paths && !paths.has(path)) continue;
      const [mode, type, , size] = entry.slice(0, delimiter).trim().split(/ +/);
      if ((mode === "100644" || mode === "100755") && type === "blob" && size && /^\d+$/.test(size)) {
        result.set(path, Number(size));
      }
    }
  }
  return result;
}

/** Read optional text from the supplied commit, never using the worktree or following Git symlinks. */
export async function readPinnedCommitText(
  folder: string, commit: string, paths: readonly string[], maxTotalBytes = Infinity,
): Promise<ReadonlyMap<string, string>> {
  if (!SHA.test(commit)) throw new Error("Expected a pinned commit.");
  if (!paths.length) return new Map();
  const { run } = pinnedGit(folder);
  const wanted = new Set(paths);
  const entries = decode(await run("ls-tree", "-r", "-l", "-z", commit, "--", ...paths)).split("\0").filter(Boolean);
  const result = new Map<string, string>();
  let totalBytes = 0;
  for (const entry of entries) {
    const delimiter = entry.indexOf("\t");
    const path = entry.slice(delimiter + 1);
    const [mode, type, object, size] = entry.slice(0, delimiter).trim().split(/ +/);
    if (delimiter === -1 || !wanted.has(path) || (mode !== "100644" && mode !== "100755") || type !== "blob") continue;
    if (!object || !SHA.test(object) || !size || !/^\d+$/.test(size) || Number(size) > 1024 * 1024) {
      throw new Error("Committed review context is outside the text size limit.");
    }
    totalBytes += Number(size);
    if (totalBytes > maxTotalBytes) throw new Error("Committed review text exceeds the capture limit.");
    const blob = await run("cat-file", "blob", object);
    if (blob.length !== Number(size) || blob.includes(0)) throw new Error("Committed review context is not valid text.");
    result.set(path, decode(blob));
  }
  return result;
}

/** Capture exclusive, bounded committed input. Never invoke checkout filters for blob reads. */
export async function pinScanSource(folder: string, paths: readonly string[], diff?: string, options: { ignoredWorktreePaths?: readonly string[]; changedPaths?: readonly string[]; protectedPaths?: readonly string[]; allowUnrelatedChanges?: boolean } = {}): Promise<PinnedScanSource | undefined> {
  const wanted = new Set(paths);
  const ignored = new Set(options.ignoredWorktreePaths);
  const protectedPaths = [...new Set([...paths, ...(options.changedPaths ?? []), ...(options.protectedPaths ?? [])])];
  if (paths.some(path => ignored.has(path)) || !wanted.size || wanted.size > MAX_PINNED_SOURCE_FILES || wanted.size !== paths.length
    || paths.some(path => !path || path.includes("\\") || /[\x00-\x1f\x7f]/.test(path) || path.split("/").some(segment => !segment || segment === "." || segment === ".."))) return;
  try {
    const { run, resolve } = pinnedGit(folder);
    const clean = async () => {
      const index = decode(await run("ls-files", "-v", "-z", "--", ...paths)).split("\0").filter(Boolean);
      if (index.length !== wanted.size || index.some(entry => !entry.startsWith("H ") || !wanted.has(entry.slice(2)))) return false;
      return (await worktreeStatus(run)).split("\0").every(entry => {
        if (!entry) return true;
        const path = entry.slice(3);
        if ((entry.startsWith("?? ") || entry.startsWith(" M ")) && ignored.has(path)) return true;
        return options.allowUnrelatedChanges === true && unrelatedStatusEntry(entry, protectedPaths);
      });
    };
    if (decode(await run("rev-parse", "--show-prefix")).trim() || !await clean()) return;
    const head = await resolve("HEAD");
    const base = diff === undefined ? undefined : await resolve(diff);
    if (!SHA.test(head) || (base !== undefined && !SHA.test(base))) return;
    if (base) {
      const changed = new Set(await changedSources(run, base, head));
      if (paths.some(path => !changed.has(path))) return;
      if (options.changedPaths && (changed.size !== options.changedPaths.length || options.changedPaths.some(path => !changed.has(path)))) return;
    }

    const inventory = new Map<string, { object: string; size: number }>();
    for (const entry of decode(await run("ls-tree", "-r", "-l", "-z", head, "--", ...paths)).split("\0")) {
      if (!entry) continue;
      const delimiter = entry.indexOf("\t");
      const path = entry.slice(delimiter + 1);
      if (delimiter === -1 || !wanted.has(path)) return;
      const [mode, type, object, size] = entry.slice(0, delimiter).trim().split(/ +/);
      if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !object || !SHA.test(object) || !size || !/^\d+$/.test(size)) return;
      inventory.set(path, { object, size: Number(size) });
    }
    if (inventory.size !== wanted.size || [...inventory.values()].reduce((sum, file) => sum + file.size, 0) > pinnedSourceByteLimit(wanted.size)) return;
    const files = [];
    for (const path of [...wanted].sort()) {
      const { object, size } = inventory.get(path)!;
      const blob = await run("cat-file", "blob", object);
      if (blob.length !== size || blob.includes(0)) return;
      files.push({ path, content: decode(blob) });
    }
    if (head !== await resolve("HEAD") || (diff !== undefined && base !== await resolve(diff)) || !await clean()) return;
    return { head, ...(base ? { base } : {}), files };
  } catch {
    return undefined;
  }
}

export function fitsPinnedInferenceSource(files: PinnedScanSource["files"]): boolean {
  return files.length > 0 && files.length <= MAX_PINNED_SOURCE_FILES
    && files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content), 0) <= pinnedSourceByteLimit(files.length);
}

/** Capture selected worktree bytes without writing to Git or reading through symlinks. */
export async function pinWorktreeSource(folder: string, paths: readonly string[], mode: "single" | "batch" = "single"): Promise<PinnedScanSource | undefined> {
  const source = await captureWorktreeSource(folder, paths, mode);
  if (source?.head) return source;
}

export function pinDirectorySource(folder: string, paths: readonly string[], mode: "single" | "batch" | "advisory" = "single"): Promise<ReviewSource | undefined> {
  return captureWorktreeSource(folder, paths, mode === "single" ? "directory" : mode === "advisory" ? "directory-advisory" : "directory-batch");
}

/** Recheck against an existing digest without retaining a second copy of the snapshot. */
export async function worktreeSnapshotMatches(folder: string, source: ReviewSource): Promise<boolean> {
  if (!source.worktreeDigest) return false;
  return Boolean(await captureWorktreeSource(folder, source.files.map(file => file.path), source.head ? "batch" : "directory-batch", source));
}

async function captureWorktreeSource(
  folder: string, paths: readonly string[], mode: "single" | "batch" | "directory" | "directory-batch" | "directory-advisory", expected?: Pick<ReviewSource, "head" | "worktreeDigest">,
): Promise<ReviewSource | undefined> {
  const advisory = mode === "directory-advisory";
  const directory = mode === "directory" || mode === "directory-batch" || advisory;
  const limits = mode === "batch" || mode === "directory-batch" ? DEFAULT_INVENTORY_LIMITS
    : { files: MAX_PINNED_SOURCE_FILES, bytes: advisory ? MAX_ADVISORY_SOURCE_BYTES : pinnedSourceByteLimit(paths.length) };
  const maxFileBytes = advisory ? MAX_ADVISORY_SOURCE_BYTES : MAX_PINNED_SINGLE_FILE_BYTES;
  if (!paths.length || paths.length > limits.files || new Set(paths).size !== paths.length
      || paths.some(path => !path || /[\\:\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git"))) return;
  try {
    const root = realpathSync(folder);
    const { resolve } = pinnedGit(root);
    const head = directory ? undefined : await resolve("HEAD");
    if (!directory && (!head || !SHA.test(head) || (expected && expected.head !== head))) return;
    const sorted = [...paths].sort();
    const capture = (retain: boolean) => {
      let remaining = limits.bytes;
      const files: Array<{ path: string; content: string }> = [];
      const hash = createHash("sha256");
      // Hash the existing JSON array encoding one file at a time for older resume receipts.
      hash.update("[");
      for (const [index, path] of sorted.entries()) {
        const full = join(root, path);
        if (realpathSync(full) !== full) throw new Error("Selected source is a symlink.");
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = fstatSync(fd, { bigint: true });
          if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(Math.min(remaining, maxFileBytes))) throw new Error("Selected source is outside the snapshot limits.");
          const bytes = Buffer.alloc(Number(before.size) + 1);
          let length = 0;
          while (length < bytes.length) {
            const read = readSync(fd, bytes, length, bytes.length - length, length);
            if (!read) break;
            length += read;
          }
          const after = fstatSync(fd, { bigint: true });
          const current = lstatSync(full, { bigint: true });
          const same = (stat: typeof before) => stat.dev === before.dev && stat.ino === before.ino && stat.nlink === before.nlink
            && stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
          if (BigInt(length) !== before.size || !same(after) || !same(current) || realpathSync(full) !== full) throw new Error("Selected source changed during capture.");
          const content = bytes.subarray(0, length);
          if (content.includes(0)) throw new Error("Selected source is binary.");
          remaining -= length;
          const file = { path, content: decode(content) };
          if (index > 0) hash.update(",");
          hash.update(JSON.stringify(file));
          if (retain) files.push(file);
        } finally { closeSync(fd); }
      }
      return { files, worktreeDigest: hash.update("]").digest("hex") };
    };
    const snapshot = capture(!expected);
    const verifiedDigest = expected?.worktreeDigest ?? capture(false).worktreeDigest;
    if (snapshot.worktreeDigest !== verifiedDigest || (head && head !== await resolve("HEAD"))) return;
    return head ? { head, ...snapshot } : snapshot;
  } catch { return undefined; }
}
