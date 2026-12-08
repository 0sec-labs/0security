import { createHash } from "node:crypto";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { z } from "zod";
import { readFolderFile } from "./folder-files.js";
import { MAX_PINNED_SOURCE_FILES, pinScanSource, resolvePinnedSourceDiff, type PinnedScanSource } from "./scan-pinned-source.js";
import { pinPrDiff, type PinnedPrDiff } from "./scan-pinned-pr-diff.js";
import { reviewScopeFiles } from "./scan-review.js";

export const WORKBENCH_SOURCE_MANIFEST = "/home/zero/.0/pinned-source.json";

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const manifestSchema = z.object({
  head: sha,
  diff: z.object({ ref: z.string().min(1).max(256), base: sha,
    prFiles: z.array(z.object({ path: z.string().max(1024), patch: z.string().max(65536),
      addedLines: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])).min(1) }).strict()).max(MAX_PINNED_SOURCE_FILES).optional(),
  }).strict().optional(),
  files: z.array(z.object({ path: z.string().min(1).max(1024), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(MAX_PINNED_SOURCE_FILES),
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
  const pr = option("--skill") === "pr-diff-review";
  const diff = ref ? await resolvePinnedSourceDiff(folder, ref, { allChanges: pr }) : undefined;
  if (ref && !diff) return;
  if (diff && ref && !diff.paths.length) return { head: diff.head, diff: { ref, base: diff.base }, files: [] };
  const paths = reviewScopeFiles(folder, diff?.paths);
  if (diff && paths.length !== diff.paths.length) return;
  const source = await pinScanSource(folder, paths, diff?.base, { changedPaths: diff?.paths });
  if (!source || (diff && (diff.head !== source.head || diff.base !== source.base))) return;
  const patch = pr ? await pinPrDiff(folder, source) : undefined;
  if (pr && !patch) return;
  const candidate = manifestSchema.safeParse({ head: source.head,
    ...(diff && ref ? { diff: { ref, base: diff.base, prFiles: patch?.files } } : {}),
    files: source.files.map(file => ({ path: file.path, digest: digest(file.content) })) });
  return candidate.data;
}

function readManifest(folder: string, ref?: string): WorkbenchSourceManifest | undefined {
  if (folder !== "/workspace" || !isAdmittedSmolvmWorkbench()) return;
  try {
    const text = readFolderFile("/home/zero/.0", "pinned-source.json", { maxBytes: 512 * 1024 });
    const manifest = text ? validateWorkbenchSource(JSON.parse(text)) : undefined;
    if (manifest?.diff?.ref === ref) return manifest;
  } catch { return; }
}

export function workbenchDiffPaths(folder: string, ref: string): string[] | undefined {
  return readManifest(folder, ref)?.files.map(file => file.path);
}

export function readWorkbenchPrDiff(folder: string, source: PinnedScanSource, ref: string): PinnedPrDiff | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest || manifest.head !== source.head || manifest.diff?.base !== source.base || !manifest.diff?.prFiles) return;
  return { head: manifest.head, base: manifest.diff.base, files: manifest.diff.prFiles };
}

export function readWorkbenchSource(folder: string, paths: readonly string[], ref?: string): PinnedScanSource | undefined {
  const manifest = readManifest(folder, ref);
  if (!manifest) return;
  try {
    const entries = new Map(manifest.files.map(file => [file.path, file.digest]));
    if (paths.length !== entries.size || entries.size !== manifest.files.length) return;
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
