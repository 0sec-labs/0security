import { createHash } from "node:crypto";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { z } from "zod";
import { readFolderFile } from "./folder-files.js";
import { MAX_PINNED_SOURCE_FILES, pinScanSource, resolvePinnedSourceDiff, type PinnedScanSource } from "./scan-pinned-source.js";
import { pinPrDiff, type PinnedPrDiff } from "./scan-pinned-pr-diff.js";
import { reviewScopeFiles } from "./scan-review.js";

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_MANIFEST_FILES = 2000;
export const WORKBENCH_SOURCE_MANIFEST = "/home/zero/.0/pinned-source.json";

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const manifestSchema = z.object({
  head: sha,
  diff: z.object({ ref: z.string().min(1).max(256), base: sha,
    prFiles: z.array(z.object({ path: z.string().max(1024), patch: z.string().max(65536),
      addedLines: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])).min(1) }).strict()).max(MAX_MANIFEST_FILES).optional(),
  }).strict().optional(),
  files: z.array(z.object({ path: z.string().min(1).max(1024), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(MAX_MANIFEST_FILES),
}).strict().refine(manifest => manifest.files.length > 0 || manifest.diff !== undefined);
export const validateWorkbenchSource = (value: unknown) => manifestSchema.parse(value);
export type WorkbenchSourceManifest = z.infer<typeof manifestSchema>;

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/** Capture only the pinned selection and optional PR patch from the clean host checkout. */
export async function captureWorkbenchSource(folder: string, args: readonly string[] = []): Promise<WorkbenchSourceManifest | undefined> {
  const flags = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
  const option = (name: string) => {
    const index = flags.findLastIndex(arg => arg === name || arg.startsWith(name + "="));
    return index < 0 ? undefined : flags[index] === name ? flags[index + 1] : flags[index]!.slice(name.length + 1);
  };
  const ref = option("--diff");
  const skill = option("--skill") ?? "scan";
  if (!["scan", "review", "policy-check", "pr-diff-review"].includes(skill)) return;
  const pr = skill === "pr-diff-review";
  const diff = ref ? await resolvePinnedSourceDiff(folder, ref, { allChanges: pr }) : undefined;
  if (ref && !diff) return;
  if (diff && ref && !diff.paths.length) return { head: diff.head, diff: { ref, base: diff.base }, files: [] };
  const paths = reviewScopeFiles(folder, diff?.paths);
  if (diff && paths.length !== diff.paths.length) return;
  if (!paths.length || paths.length > MAX_MANIFEST_FILES) return;
  let head = diff?.head;
  const files: WorkbenchSourceManifest["files"] = [];
  const prFiles: PinnedPrDiff["files"][number][] = [];
  let patchBytes = 0;
  for (let offset = 0; offset < paths.length; offset += MAX_PINNED_SOURCE_FILES) {
    const source = await pinScanSource(folder, paths.slice(offset, offset + MAX_PINNED_SOURCE_FILES), diff?.base, { changedPaths: diff?.paths });
    if (!source || (head && source.head !== head) || source.base !== diff?.base) return;
    head = source.head;
    files.push(...source.files.map(file => ({ path: file.path, digest: digest(file.content) })));
    if (pr) {
      const patch = await pinPrDiff(folder, source, { allowSubset: true });
      if (!patch) return;
      prFiles.push(...patch.files);
      patchBytes += patch.files.reduce((total, file) => total + Buffer.byteLength(file.patch), 0);
      if (patchBytes > MAX_MANIFEST_BYTES) return;
    }
  }
  const candidate = manifestSchema.safeParse({ head, files,
    ...(diff && ref ? { diff: { ref, base: diff.base, ...(pr ? { prFiles } : {}) } } : {}) });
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
  return manifest?.files.length ? { head: manifest.head, base: manifest.diff?.base, paths: manifest.files.map(file => file.path) } : undefined;
}

export function workbenchDiffPaths(folder: string, ref: string): string[] | undefined {
  return readManifest(folder, ref)?.files.map(file => file.path);
}

export function readWorkbenchPrDiff(folder: string, source: PinnedScanSource, ref: string): PinnedPrDiff | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest || manifest.head !== source.head || manifest.diff?.base !== source.base || !manifest.diff?.prFiles) return;
  const paths = new Set(source.files.map(file => file.path));
  return { head: manifest.head, base: manifest.diff.base, files: manifest.diff.prFiles.filter(file => paths.has(file.path)) };
}

export function readWorkbenchSource(folder: string, paths: readonly string[], ref?: string, allowSubset = false): PinnedScanSource | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest) return;
  try {
    const entries = new Map(manifest.files.map(file => [file.path, file.digest]));
    if (paths.length > MAX_PINNED_SOURCE_FILES || (!allowSubset && paths.length !== entries.size) || entries.size !== manifest.files.length) return;
    const files = [];
    for (const path of paths) {
      if (!entries.has(path) || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) return;
      const content = readFolderFile(folder, path, { maxBytes: 64 * 1024 });
      if (content === undefined || digest(content) !== entries.get(path)) return;
      files.push({ path, content });
    }
    return { head: manifest.head, ...(manifest.diff ? { base: manifest.diff.base } : {}), files };
  } catch { return; }
}
