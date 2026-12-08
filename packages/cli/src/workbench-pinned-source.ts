import { createHash } from "node:crypto";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { z } from "zod";
import { readFolderFile } from "./folder-files.js";
import { MAX_PINNED_SOURCE_FILES, pinScanSource, type PinnedScanSource } from "./scan-pinned-source.js";
import { reviewScopeFiles } from "./scan-review.js";

export const WORKBENCH_SOURCE_MANIFEST = "/home/zero/.0/pinned-source.json";

const manifestSchema = z.object({
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  files: z.array(z.object({ path: z.string().min(1).max(1024), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(MAX_PINNED_SOURCE_FILES),
}).strict();
export const validateWorkbenchSource = (value: unknown) => manifestSchema.parse(value);
export type WorkbenchSourceManifest = z.infer<typeof manifestSchema>;

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/** The guest receives identities and hashes. The host checks clean Git blobs before the snapshot is made. */
export async function captureWorkbenchSource(folder: string): Promise<WorkbenchSourceManifest | undefined> {
  const source = await pinScanSource(folder, reviewScopeFiles(folder));
  if (!source) return;
  const candidate = manifestSchema.safeParse({ head: source.head, files: source.files.map(file => ({ path: file.path, digest: digest(file.content) })) });
  return candidate.data;
}

export function readWorkbenchSource(folder: string, paths: readonly string[]): PinnedScanSource | undefined {
  if (folder !== "/workspace" || !isAdmittedSmolvmWorkbench()) return;
  try {
    const text = readFolderFile("/home/zero/.0", "pinned-source.json", { maxBytes: 64 * 1024 });
    if (!text) return;
    const manifest = validateWorkbenchSource(JSON.parse(text));
    const entries = new Map(manifest.files.map(file => [file.path, file.digest]));
    if (paths.length !== entries.size || entries.size !== manifest.files.length) return;
    const files = [];
    for (const path of paths) {
      if (!entries.has(path) || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) return;
      const content = readFolderFile(folder, path, { maxBytes: 64 * 1024 });
      if (content === undefined || digest(content) !== entries.get(path)) return;
      files.push({ path, content });
    }
    return { head: manifest.head, files };
  } catch { return; }
}
