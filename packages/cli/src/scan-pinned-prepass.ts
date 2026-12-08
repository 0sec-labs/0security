import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseScannerList } from "@0/engine/shared";
import { runPrePass } from "./prepass.js";
import type { PinnedScanSource } from "./scan-pinned-source.js";

export interface PinnedPrepassLead { path: string; line: number; rule: string }

/** Scan the exact regular blobs approved for the model, in a private directory with repository scanner config disabled. */
export async function runPinnedPrepass(
  source: PinnedScanSource, signal?: AbortSignal,
): Promise<{ tools: string[]; leads: PinnedPrepassLead[] }> {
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
    const prepass = await runPrePass(folder, parseScannerList(undefined), [], { signal, timeoutSeconds: 10, repoIgnores: false });
    const lines = new Map(source.files.map(file => [file.path, file.content.split("\n").length]));
    const leads = (prepass?.leads ?? []).flatMap(lead => {
      const { path, startLine, ruleId } = lead;
      if (!path || startLine === undefined || !Number.isSafeInteger(startLine) || startLine < 1 || startLine > (lines.get(path) ?? 0)) return [];
      return [{ path, line: startLine, rule: ruleId.slice(0, 120) }];
    }).slice(0, 60);
    return { tools: prepass?.tools ?? [], leads };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
