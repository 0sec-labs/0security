import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseScannerList, type PrePassLeads } from "@0/engine/shared";
import { runPrePass } from "./prepass.js";
import type { PinnedScanSource } from "./scan-pinned-source.js";

export interface PinnedPrepassLead { path: string; line: number; rule: string; custom?: true }

export function scopedPrepassLeads(source: PinnedScanSource, prepass?: PrePassLeads): PinnedPrepassLead[] {
  const lines = new Map(source.files.map(file => [file.path, file.content.split("\n").length]));
  return (prepass?.leads ?? []).flatMap(lead => {
    const { path, startLine, ruleId } = lead;
    if (!path || startLine === undefined || !Number.isSafeInteger(startLine) || startLine < 1 || startLine > (lines.get(path) ?? 0)) return [];
    return [{ path, line: startLine, rule: ruleId.slice(0, 120), ...(lead.ruleSource === "custom" ? { custom: true as const } : {}) }];
  }).slice(0, 60);
}

/** Materialize only the captured files for static scanners. */
export async function withPinnedPrepassSource<T>(source: PinnedScanSource, scan: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(resolve(tmpdir(), "0-pinned-prepass-"));
  try {
    for (const file of source.files) {
      const destination = resolve(folder, file.path);
      const path = relative(folder, destination);
      if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) || (process.platform === "win32" && file.path.includes(":"))) {
        throw new Error("The source path cannot be materialized for the pattern scan.");
      }
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, file.content, { mode: 0o600, flag: "wx" });
    }
    return await scan(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Scan the exact regular blobs approved for the model with repository scanner config disabled. */
export function scanPinnedPrepass(
  source: PinnedScanSource, signal?: AbortSignal, scanners = parseScannerList(undefined), rules: string[] = [],
): Promise<PrePassLeads | undefined> {
  return withPinnedPrepassSource(source, folder =>
    runPrePass(folder, scanners, rules, { signal, timeoutSeconds: 10, repoIgnores: false }));
}

export async function runPinnedPrepass(
  source: PinnedScanSource, signal?: AbortSignal, scanners?: string[], rules?: string[],
): Promise<{ tools: string[]; leads: PinnedPrepassLead[] }> {
  const prepass = await scanPinnedPrepass(source, signal, scanners, rules);
  return { tools: prepass?.tools ?? [], leads: scopedPrepassLeads(source, prepass) };
}
