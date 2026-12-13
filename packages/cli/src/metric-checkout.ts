import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";
import { metricRepositoryFromOrigin } from "./metric-pr.js";

const exec = promisify(execFile);

export async function checkoutOrigin(folder: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", ["-C", folder, ...UNTRUSTED_GIT_BASE_CONFIG, "remote", "get-url", "origin"], {
      timeout: 5000, maxBuffer: 64 * 1024,
    });
    return stdout.trim() || undefined;
  } catch { return undefined; }
}

/** Only a supported origin's opaque hash belongs in the ledger. A missing origin never fails a run. */
export async function checkoutMetric(folder?: string, readOrigin = checkoutOrigin): Promise<{ repositoryId?: string }> {
  if (!folder) return {};
  try {
    const origin = await readOrigin(folder);
    const repositoryId = origin && metricRepositoryFromOrigin(origin, process.env.BITBUCKET_URL);
    return repositoryId ? { repositoryId } : {};
  } catch { return {}; }
}
