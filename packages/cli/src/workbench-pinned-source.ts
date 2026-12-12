import { createHash } from "node:crypto";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { z } from "zod";
import { readFolderFile } from "./folder-files.js";
import { cleanPinnedHead, fitsPinnedInferenceSource, MAX_PINNED_SINGLE_FILE_BYTES, MAX_PINNED_SOURCE_BYTES, MAX_PINNED_SOURCE_FILES, pinScanSource, pinnedCommitFileSizes, readPinnedCommitText, resolvePinnedSourceDiff, type PinnedScanSource } from "./scan-pinned-source.js";
import { includeDeletedPrFiles, pinPrDiff, type PinnedPrDiff } from "./scan-pinned-pr-diff.js";
import { reviewScopeFiles } from "./scan-review.js";
import { isDeploymentConfig, isJavaBuildFile } from "./commands/review-source-paths.js";

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_MANIFEST_FILES = 2000;
export const WORKBENCH_SOURCE_MANIFEST = "/home/zero/.0/pinned-source.json";

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const manifestSchema = z.object({
  head: sha,
  diff: z.object({ ref: z.string().min(1).max(256), base: sha,
    partialPr: z.literal(true).optional(),
    omittedPaths: z.array(z.string().min(1).max(1024).refine(path => !/[\\\x00-\x1f\x7f]/.test(path)
      && path.split("/").every(part => part && part !== "." && part !== ".."))).min(1).max(MAX_MANIFEST_FILES).optional(),
    prFiles: z.array(z.object({ path: z.string().max(1024), patch: z.string().max(65536),
      addedLines: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])),
      deletionAnchors: z.array(z.number().int().positive()).min(1).optional(),
      baseLines: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])).min(1).optional(),
    }).strict().refine(file => Number(Boolean(file.addedLines.length)) + Number(Boolean(file.deletionAnchors)) + Number(Boolean(file.baseLines)) === 1)).max(MAX_MANIFEST_FILES).optional(),
  }).strict().optional(),
  files: z.array(z.object({ path: z.string().min(1).max(1024), digest: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().nonnegative().max(MAX_PINNED_SINGLE_FILE_BYTES).optional(), deletedSource: z.string().max(MAX_PINNED_SINGLE_FILE_BYTES).optional() }).strict()).max(MAX_MANIFEST_FILES),
}).strict().refine(manifest => manifest.files.length > 0 || manifest.diff !== undefined)
  .refine(manifest => {
    const deletions = new Set(manifest.diff?.prFiles?.filter(file => file.baseLines).map(file => file.path));
    return manifest.files.every(file => file.deletedSource === undefined ? !deletions.has(file.path)
      : deletions.delete(file.path) && file.bytes === Buffer.byteLength(file.deletedSource)) && !deletions.size;
  }).refine(manifest => !manifest.diff?.partialPr || (manifest.files.length === 0 && manifest.diff.prFiles === undefined))
  .refine(manifest => {
    const omitted = manifest.diff?.omittedPaths;
    if (!omitted) return true;
    const paths = new Set(omitted);
    return paths.size === omitted.length && manifest.files.length + paths.size <= MAX_MANIFEST_FILES
      && (manifest.diff?.partialPr || Boolean(manifest.diff?.prFiles?.length))
      && manifest.files.every(file => !paths.has(file.path));
  });
export const validateWorkbenchSource = (value: unknown) => manifestSchema.parse(value);
export type WorkbenchSourceManifest = z.infer<typeof manifestSchema>;

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/** Capture only the pinned selection and optional PR patch from the clean host checkout. */
export async function captureWorkbenchSource(
  folder: string, args: readonly string[] = [], options: { sourceVerification?: boolean } = {},
): Promise<WorkbenchSourceManifest | undefined> {
  const flags = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
  const option = (name: string) => {
    const index = flags.findLastIndex(arg => arg === name || arg.startsWith(name + "="));
    return index < 0 ? undefined : flags[index] === name ? flags[index + 1] : flags[index]!.slice(name.length + 1);
  };
  const explicitSource = options.sourceVerification ? option("--source-file") : undefined;
  if (explicitSource !== undefined) {
    if (explicitSource.length > 1024 || /[\\\x00-\x1f\x7f]/u.test(explicitSource)
      || explicitSource.split("/").some(part => !part || part === "." || part === "..")) return;
    const head = await cleanPinnedHead(folder);
    if (!head) return;
    const source = await readPinnedCommitText(folder, head, [explicitSource], MAX_PINNED_SINGLE_FILE_BYTES).catch(() => undefined);
    const content = source?.get(explicitSource);
    if (content === undefined || await cleanPinnedHead(folder) !== head) return;
    return { head, files: [{ path: explicitSource, digest: digest(content), bytes: Buffer.byteLength(content) }] };
  }
  const ref = option("--diff");
  const skill = option("--skill") ?? "scan";
  if (!["scan", "review", "policy-check", "pr-diff-review"].includes(skill)) return;
  const pr = skill === "pr-diff-review";
  const allowPartial = pr && flags.includes("--allow-partial");
  const diff = ref ? await resolvePinnedSourceDiff(folder, ref, { allChanges: pr }) : undefined;
  if (ref && !diff) return;
  if (diff && ref && !diff.paths.length) return { head: diff.head, diff: { ref, base: diff.base }, files: [] };
  const paths = reviewScopeFiles(folder, diff?.paths);
  const head = diff?.head ?? await cleanPinnedHead(folder);
  if (!head || (diff?.paths.length ?? paths.length) > MAX_MANIFEST_FILES) return;
  const includeDeletions = pr && !option("--matchers") && !flags.includes("--repo-matchers");
  const deleted = diff && includeDeletions && paths.length !== diff.paths.length
    ? await includeDeletedPrFiles(folder, diff.base, { head, base: diff.base, files: [] }, false, { allowPartial }) : undefined;
  const selected = new Set([...paths, ...(deleted?.files.map(file => file.path) ?? [])]);
  const omittedPaths = allowPartial ? diff?.paths.filter(path => !selected.has(path)) ?? [] : [];
  if (!allowPartial && diff && paths.length + (deleted?.files.length ?? 0) !== diff.paths.length) {
    if (pr && ref && !paths.length) {
      const removed = await resolvePinnedSourceDiff(folder, diff.base, { onlyDeletions: true });
      if (removed?.head === diff.head && removed.base === diff.base && removed.paths.length === diff.paths.length) {
        return { head, diff: { ref, base: diff.base, partialPr: true }, files: [] };
      }
    }
    return;
  }
  if (!selected.size && !omittedPaths.length && !options.sourceVerification) return;
  const sizes = await pinnedCommitFileSizes(folder, head, new Set(paths)).catch(() => undefined);
  if (sizes?.size !== paths.length) return;
  const groups: string[][] = [];
  let group: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = sizes.get(path)!;
    if (size > MAX_PINNED_SINGLE_FILE_BYTES) return;
    if (group.length && (group.length === MAX_PINNED_SOURCE_FILES || bytes + size > MAX_PINNED_SOURCE_BYTES)) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(path);
    bytes += size;
  }
  if (group.length) groups.push(group);
  const files: WorkbenchSourceManifest["files"] = [];
  const prFiles: PinnedPrDiff["files"][number][] = [];
  let patchBytes = 0;
  if (deleted?.files.length) {
    const patch = await pinPrDiff(folder, deleted, { allowSubset: true, omitUncitable: allowPartial });
    if (!patch) return !paths.length && diff && ref
      ? { head, diff: { ref, base: diff.base, partialPr: true }, files: [] } : undefined;
    prFiles.push(...patch.files);
    patchBytes += patch.files.reduce((total, file) => total + Buffer.byteLength(file.patch), 0);
    const citable = new Set(patch.files.map(file => file.path));
    for (const file of deleted.files) {
      if (!citable.has(file.path)) omittedPaths.push(file.path);
      else files.push({ path: file.path, digest: digest(file.content), bytes: Buffer.byteLength(file.content), deletedSource: file.content });
    }
  }
  for (const group of groups) {
    const source = await pinScanSource(folder, group, diff?.base, { changedPaths: diff && !omittedPaths.length ? paths : undefined });
    if (!source || source.head !== head || source.base !== diff?.base) return;
    let captured = source.files;
    if (pr) {
      const patch = await pinPrDiff(folder, source, { allowSubset: true, omitUncitable: allowPartial });
      if (!patch) return;
      prFiles.push(...patch.files);
      patchBytes += patch.files.reduce((total, file) => total + Buffer.byteLength(file.patch), 0);
      if (patchBytes > MAX_MANIFEST_BYTES) return;
      if (allowPartial) {
        const citable = new Set(patch.files.map(file => file.path));
        captured = source.files.filter(file => {
          if (citable.has(file.path)) return true;
          omittedPaths.push(file.path);
          return false;
        });
      }
    }
    files.push(...captured.map(file => ({ path: file.path, digest: digest(file.content), bytes: Buffer.byteLength(file.content) })));
  }
  omittedPaths.sort();
  const prEvidence = files.length ? { prFiles } : { partialPr: true as const };
  const manifest = { head, files,
    ...(diff && ref ? { diff: { ref, base: diff.base, ...(pr ? prEvidence : {}),
      ...(omittedPaths.length ? { omittedPaths } : {}) } } : {}) };
  if (options.sourceVerification && !diff) {
    const candidates = await pinnedCommitFileSizes(folder, head).catch(() => undefined);
    const selected = new Set(paths);
    const configs: WorkbenchSourceManifest["files"] = [];
    for (const [path, size] of candidates ?? []) {
      if (files.length + configs.length >= MAX_MANIFEST_FILES) break;
      if (selected.has(path) || size > MAX_PINNED_SINGLE_FILE_BYTES
        || (!isDeploymentConfig(path) && !isJavaBuildFile(path))) continue;
      const text = (await readPinnedCommitText(folder, head, [path], size).catch(() => undefined))?.get(path);
      if (text !== undefined) configs.push({ path, digest: digest(text), bytes: size });
    }
    if (await cleanPinnedHead(folder) !== head) return;
    const expanded = manifestSchema.safeParse({ ...manifest, files: [...files, ...configs] });
    if (expanded.success && Buffer.byteLength(JSON.stringify(expanded.data)) <= MAX_MANIFEST_BYTES) return expanded.data;
  }
  const candidate = manifestSchema.safeParse(manifest);
  if (candidate.success && Buffer.byteLength(JSON.stringify(candidate.data)) <= MAX_MANIFEST_BYTES) return candidate.data;
}

function readManifest(folder: string, ref?: string): WorkbenchSourceManifest | undefined {
  if (folder !== "/workspace" || !isAdmittedSmolvmWorkbench()) return;
  try {
    const text = readFolderFile("/home/zero/.0", "pinned-source.json", { maxBytes: MAX_MANIFEST_BYTES });
    const manifest = text ? validateWorkbenchSource(JSON.parse(text)) : undefined;
    if (manifest?.diff?.ref === ref) return manifest;
  } catch { return; }
}

export function workbenchSourceRevision(folder: string, ref?: string) {
  const manifest = readManifest(folder, ref);
  if (!manifest?.files.length) return;
  const sizes = new Map(manifest.files.flatMap(file => file.bytes === undefined ? [] : [[file.path, file.bytes] as const]));
  return { head: manifest.head, base: manifest.diff?.base, paths: manifest.files.map(file => file.path),
    ...(manifest.diff?.omittedPaths ? { omittedPaths: manifest.diff.omittedPaths } : {}),
    deletedPaths: manifest.files.filter(file => file.deletedSource !== undefined).map(file => file.path),
    ...(sizes.size === manifest.files.length ? { sizes } : {}) };
}

export function workbenchEmptyPrRevision(folder: string, ref: string) {
  const manifest = readManifest(folder, ref);
  if (!manifest?.diff || manifest.files.length) return;
  return { head: manifest.head, base: manifest.diff.base, partialPr: manifest.diff.partialPr, omittedPaths: manifest.diff.omittedPaths };
}

export function workbenchDiffPaths(folder: string, ref: string): string[] | undefined {
  return readManifest(folder, ref)?.files.map(file => file.path);
}

export function readWorkbenchPrDiff(folder: string, source: PinnedScanSource, ref: string): PinnedPrDiff | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest || manifest.head !== source.head || manifest.diff?.base !== source.base || !manifest.diff?.prFiles) return;
  const sourceFiles = new Map(source.files.map(file => [file.path, file]));
  const files = manifest.diff.prFiles.filter(file => sourceFiles.has(file.path));
  if (new Set(files.map(file => file.path)).size !== source.files.length || files.length !== source.files.length
    || files.some(file => file.baseLines
      ? sourceFiles.get(file.path)?.baseRevision !== manifest.diff?.base
      : sourceFiles.get(file.path)?.baseRevision !== undefined)) return;
  return { head: manifest.head, base: manifest.diff.base, files,
    ...(manifest.diff.omittedPaths ? { omittedPaths: manifest.diff.omittedPaths } : {}) };
}

function manifestEntries(manifest: WorkbenchSourceManifest) {
  const entries = new Map(manifest.files.map(file => [file.path, file]));
  return entries.size === manifest.files.length ? entries : undefined;
}

function readManifestFile(folder: string, entry: WorkbenchSourceManifest["files"][number]): string | undefined {
  const { path } = entry;
  if (path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) return;
  const content = entry.deletedSource ?? readFolderFile(folder, path, { maxBytes: MAX_PINNED_SINGLE_FILE_BYTES });
  if (content === undefined || digest(content) !== entry.digest
    || (entry.bytes !== undefined && Buffer.byteLength(content) !== entry.bytes)) return;
  return content;
}

export function readWorkbenchSource(folder: string, paths: readonly string[], ref?: string, allowSubset = false): PinnedScanSource | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest) return;
  try {
    const entries = manifestEntries(manifest);
    if (!entries || paths.length > MAX_PINNED_SOURCE_FILES || (!allowSubset && paths.length !== entries.size)) return;
    const files = [];
    for (const path of paths) {
      const entry = entries.get(path);
      const content = entry && readManifestFile(folder, entry);
      if (content === undefined) return;
      files.push({ path, content, ...(entry?.deletedSource !== undefined ? { baseRevision: manifest.diff!.base } : {}) });
    }
    if (!fitsPinnedInferenceSource(files)) return;
    return { head: manifest.head, ...(manifest.diff ? { base: manifest.diff.base } : {}), files };
  } catch { return; }
}

/** Verify complete files against the admitted host manifest within a caller-supplied read limit. */
export function readWorkbenchCommittedText(
  folder: string, revision: { head: string; base?: string }, paths: readonly string[], maxTotalBytes: number, ref?: string,
): ReadonlyMap<string, string> {
  const manifest = readManifest(folder, ref);
  const entries = manifest && manifestEntries(manifest);
  if (!entries || manifest.head !== revision.head || manifest.diff?.base !== revision.base) {
    throw new Error("The workbench source manifest changed before the pinned read.");
  }
  const files = new Map<string, string>();
  let bytes = 0;
  for (const path of new Set(paths)) {
    const entry = entries.get(path);
    const content = entry && entry.deletedSource === undefined ? readManifestFile(folder, entry) : undefined;
    if (content === undefined) throw new Error("The workbench could not verify a committed source file.");
    bytes += Buffer.byteLength(content);
    if (bytes > maxTotalBytes) throw new Error("The workbench source exceeds the pinned read limit.");
    files.set(path, content);
  }
  return files;
}
