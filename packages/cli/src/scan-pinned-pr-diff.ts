import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isGitHubWorkflowPath, isIaCYamlPath, isInventorySourceFile, isReviewableIaCYaml, MAX_IAC_YAML_BYTES, UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";
import { fitsPinnedInferenceSource, MAX_PINNED_SOURCE_BYTES, MAX_PINNED_SOURCE_FILES, readPinnedCommitText, resolvePinnedSourceDiff, type PinnedScanSource } from "./scan-pinned-source.js";

const exec = promisify(execFile);
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_PATCH_BYTES = 64 * 1024;
export type AddedLineRange = readonly [start: number, end: number];
export interface PinnedPrDiff {
  head: string;
  base: string;
  omittedPaths?: readonly string[];
  files: readonly { path: string; patch: string; addedLines: readonly AddedLineRange[]; deletionAnchors?: readonly number[]; baseLines?: readonly AddedLineRange[] }[];
}

/** Bound the list of omitted paths while retaining the full scope count. */
export function emptyPinnedPrCoverage(paths: readonly string[]) {
  return {
    inScope: paths.length, opened: 0 as const, unopened: [...paths].sort().slice(0, 100), unopenedCount: paths.length,
    rounds: { allowed: 0 as const, used: 0 as const },
  };
}

export function isReviewableDeletedPrPath(path: string): boolean {
  // A removed path cannot use head-side inventory. Apply source and directory exclusions here.
  return isGitHubWorkflowPath(path) || ((isInventorySourceFile(basename(path)) || isIaCYamlPath(path)) && !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split("/").every(part => part && !part.startsWith(".") && !/^(?:node_modules|vendor|dist|build|coverage)$/i.test(part)));
}

function needsDeletedYamlClassification(path: string): boolean {
  return isIaCYamlPath(path) && !isGitHubWorkflowPath(path);
}

/** Classify deleted paths from the pinned base before adding them to a batch plan. */
export async function reviewableDeletedPrPaths(folder: string, base: string, paths: readonly string[]): Promise<string[]> {
  const candidates = paths.filter(isReviewableDeletedPrPath);
  const reviewable: string[] = [];
  for (let offset = 0; offset < candidates.length; offset += MAX_PINNED_SOURCE_FILES) {
    const group = candidates.slice(offset, offset + MAX_PINNED_SOURCE_FILES);
    const files = await readPinnedCommitText(folder, base, group, group.length * MAX_IAC_YAML_BYTES).catch(() => undefined);
    if (!files) throw new Error("The deleted PR source could not be classified.");
    for (const path of group) {
      const content = files.get(path);
      if (content?.trim() && (!needsDeletedYamlClassification(path) || isReviewableIaCYaml(content))) reviewable.push(path);
    }
  }
  return reviewable;
}

export async function canReviewDeletedPrPaths(folder: string, base: string, paths: readonly string[]): Promise<boolean> {
  return paths.every(isReviewableDeletedPrPath) && (await reviewableDeletedPrPaths(folder, base, paths).catch(() => [])).length === paths.length;
}

export async function includeDeletedPrFiles(
  folder: string, ref: string, source: PinnedScanSource, allowUnrelatedChanges = false, options: { selection?: readonly string[]; allowPartial?: boolean } = {},
): Promise<PinnedScanSource> {
  const revision = await resolvePinnedSourceDiff(folder, ref, { onlyDeletions: true, allowUnrelatedChanges });
  if (!revision || revision.head !== source.head || revision.base !== source.base) return source;
  const { selection, allowPartial } = options;
  const candidates = selection ?? revision.paths;
  const paths = allowPartial && !selection ? candidates.filter(isReviewableDeletedPrPath) : candidates;
  const removedPaths = new Set(revision.paths);
  if (!paths.length || source.files.length + paths.length > MAX_PINNED_SOURCE_FILES
    || paths.some(path => !removedPaths.has(path) || !isReviewableDeletedPrPath(path))) return source;
  try {
    const removed = await readPinnedCommitText(folder, revision.base, paths, MAX_PINNED_SOURCE_BYTES);
    const reviewable = paths.flatMap(path => {
      const content = removed.get(path);
      return content === undefined || (needsDeletedYamlClassification(path) && !isReviewableIaCYaml(content))
        ? [] : [{ path, content, baseRevision: revision.base }];
    });
    if (reviewable.length !== paths.length && (!allowPartial || selection)) return source;
    const files = [...source.files, ...reviewable];
    return fitsPinnedInferenceSource(files) ? { ...source, files } : source;
  } catch {
    return source;
  }
}

/** Read changed hunks from the same immutable commits as the source capture. */
export async function pinPrDiff(folder: string, source: PinnedScanSource, options: { allowSubset?: boolean; omitUncitable?: boolean } = {}): Promise<PinnedPrDiff | undefined> {
  const { base, head } = source;
  if (!base || !COMMIT.test(base) || !COMMIT.test(head) || !source.files.length) return;
  const deadline = Date.now() + 10_000;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const env = { ...inherited, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" };
  const git = async (...args: string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("PR diff capture timed out.");
    const { stdout } = await exec("git", ["--literal-pathspecs", ...UNTRUSTED_GIT_BASE_CONFIG, "diff",
      "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--no-relative", "--ignore-submodules=none",
      ...args], { cwd: folder, env, timeout, maxBuffer: MAX_PATCH_BYTES, encoding: "buffer" });
    if (stdout.includes(0) && args[0] !== "--name-only") throw new Error("Binary PR diff.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
  };
  try {
    const changed = new Set((await git("--name-only", "-z", base, head, "--")).split("\0").filter(Boolean));
    if ((!options.allowSubset && changed.size !== source.files.length) || source.files.some(file => !changed.has(file.path))) return;
    const files = [];
    let bytes = 0;
    for (const file of source.files) {
      const patch = await git("--patch", "--no-indent-heuristic", "--diff-algorithm=myers", "--unified=0", base, head, "--", file.path);
      bytes += Buffer.byteLength(patch);
      if (bytes > MAX_PATCH_BYTES || /^(?:Binary files |GIT binary patch)/m.test(patch)) return;
      if (/^old mode /m.test(patch) && !/^old mode 100(?:644|755)\nnew mode 100(?:644|755)$/m.test(patch)) return;
      const deleted = /^deleted file mode 100(?:644|755)$/m.test(patch);
      if (deleted !== Boolean(file.baseRevision) || (file.baseRevision && file.baseRevision !== base)) return;
      const lines = file.content.split("\n");
      const lineCount = lines.length - Number(file.content.endsWith("\n"));
      if (deleted) {
        if (!lines.some(line => line.trim())) {
          if (options.omitUncitable) continue;
          return;
        }
        const hunks = patch.split("\n").filter(line => line.startsWith("@@"));
        const entireFile = /^@@ -1(?:,(\d+))? \+0,0 @@/.exec(hunks[0] ?? "");
        if (hunks.length !== 1 || !entireFile || Number(entireFile[1] ?? 1) !== lineCount) return;
        files.push({ path: file.path, patch, addedLines: [], baseLines: [[1, lineCount] as const] });
        continue;
      }
      const addedLines: AddedLineRange[] = [];
      const deletionAnchors = new Set<number>();
      for (const line of patch.split("\n")) {
        if (!line.startsWith("@@")) continue;
        const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!header) return;
        const start = Number(header[1]);
        const count = header[2] === undefined ? 1 : Number(header[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count)) return;
        // Keep deletion hunks as patch context without giving them a head-line citation.
        if (count === 0) {
          if (start > lineCount) return;
          for (const adjacent of [start, start + 1]) {
            if (adjacent > 0 && adjacent <= lineCount && lines[adjacent - 1]?.trim()) deletionAnchors.add(adjacent);
          }
          continue;
        }
        if (start < 1 || start + count - 1 > lineCount) return;
        addedLines.push([start, start + count - 1]);
      }
      if (!addedLines.length && !deletionAnchors.size) {
        if (options.omitUncitable) continue;
        return;
      }
      files.push({ path: file.path, patch, addedLines,
        ...(!addedLines.length && deletionAnchors.size ? { deletionAnchors: [...deletionAnchors].sort((a, b) => a - b) } : {}) });
    }
    const selected = new Set(files.map(file => file.path));
    const omittedPaths = [...changed].filter(path => !selected.has(path));
    return { base, head, files, ...(omittedPaths.length ? { omittedPaths } : {}) };
  } catch {
    return undefined;
  }
}
