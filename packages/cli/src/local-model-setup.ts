import { execFile } from "node:child_process";

export const ollamaBase = "http://127.0.0.1:11434/v1";
export const gatewayBase = "http://127.0.0.1:4000/v1";
export const cloudLabel = (id: string) => /(?:^|[-:/._])cloud(?:$|[-:/._])/i.test(id);

type Model = { name?: unknown; size?: unknown; remote_host?: unknown; remote_model?: unknown };

/** Prefer a small existing local download. Disk size is a rough filter, not a memory guarantee. */
export function localPlan(data: unknown, ids: string[], ramMiB: number) {
  const rows = (data as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) return null;
  const ceilingMiB = Math.floor(ramMiB / 2);
  const choices = rows.flatMap((row: Model | null) => {
    if (!row || typeof row.name !== "string" || !ids.includes(row.name) || cloudLabel(row.name)
      || row.remote_host || row.remote_model || typeof row.size !== "number" || !Number.isSafeInteger(row.size) || row.size <= 0) return [];
    const sizeMiB = Math.ceil(row.size / 1048576);
    return sizeMiB <= ceilingMiB ? [{ model: row.name, sizeMiB }] : [];
  }).sort((a, b) => a.sizeMiB - b.sizeMiB || a.model.localeCompare(b.model));
  return { ceilingMiB, suggested: choices[0] ?? null };
}

// Only public, explicitly tagged names. Never take a registry URL, shell flags or a remote host.
export function validPull(id: string) {
  return /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) && !cloudLabel(id);
}

function executePull(id: string): Promise<boolean> {
  return new Promise(resolve => {
    const { PATH, HOME, USERPROFILE, SystemRoot, TEMP, TMPDIR } = process.env;
    execFile("ollama", ["pull", id], {
      shell: false, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024,
      env: { PATH, HOME, USERPROFILE, SystemRoot, TEMP, TMPDIR, OLLAMA_HOST: "http://127.0.0.1:11434" },
    }, error => resolve(!error));
  });
}

export async function pullModel(id: string, installed: string[], confirmed: boolean, offline: boolean, run = executePull) {
  if (offline || !validPull(id)) return "blocked";
  if (installed.includes(id)) return "installed";
  if (!confirmed) return "pending";
  return await run(id) ? "downloaded" : "failed";
}
