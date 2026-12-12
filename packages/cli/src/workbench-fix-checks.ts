import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { runSmolvmWorkbench } from "@0/engine";
import { z } from "zod";
import type { WorkbenchConfig } from "./workbench.js";
import type { CheckResult } from "./commands/fix.js";

const checkResult = z.object({
  code: z.number().int().min(0).max(255),
  output: z.string().max(512 * 1024),
}).strict();

const CHECK_SCRIPT = `
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { files, commands } = JSON.parse(readFileSync(0, "utf8"));
function checkSource() {
  try {
    for (const [path, digest] of Object.entries(files)) {
      if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest) process.exit(125);
    }
  } catch { process.exit(125); }
}
checkSource();
const results = commands.map(command => {
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd: process.cwd(), env: { HOME: "/home/zero", PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 600000,
    killSignal: "SIGKILL", maxBuffer: 256 * 1024,
  });
  checkSource();
  const output = (result.stdout || "") + (result.stderr || "");
  return { code: result.status ?? (result.error?.code === "ETIMEDOUT" ? 124 : 1),
    output: (output + (result.error ? "\\n" + result.error.code : "")).slice(0, 512 * 1024) };
});
process.stdout.write(JSON.stringify(results));
`;

export async function runWorkbenchFixChecks(
  config: WorkbenchConfig, workspaceRoot: string, commands: readonly string[],
  files: Record<string, string>, signal?: AbortSignal,
): Promise<CheckResult[]> {
  const sandbox = "SmolVM, network off";
  const failure = (code: number, output: string) => commands.map(command => ({ command, code, output, sandbox }));
  if (signal?.aborted) return failure(130, "Check cancelled.");
  const initialInput = JSON.stringify({ commands, files });
  if (Buffer.byteLength(initialInput) > 512 * 1024) return failure(1, "The workbench check request exceeds its input limit.");
  const artifactDirectory = await realpath(await mkdtemp(join(config.stateRoot, "fix-check-")));
  const deadline = AbortSignal.timeout(30 * 60_000);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let cleanupFailed = true;
  try {
    let stdout = "";
    const result = await runSmolvmWorkbench({
      image: config.image, stateRoot: config.stateRoot, workspaceRoot,
      command: ["/usr/local/bin/node", "--eval", CHECK_SCRIPT],
      environment: {}, network: false, tty: false, cpus: config.cpus, memoryMb: config.memoryMb,
      storageGb: config.storageGb, workspaceMode: "snapshot", artifactDirectory, signal: cancellation,
      transport: { initialInput, onReady: input => input.end(), onStdout: data => { stdout += data; } },
    });
    cleanupFailed = result.cleanupFailed;
    if (signal?.aborted) return failure(130, "Check cancelled.");
    if (deadline.aborted) return failure(124, "Workbench checks reached their time limit.");
    if (result.exitCode === 125) throw new Error("The isolated check snapshot differs from the approved Pi fix. No commit was created.");
    if (result.cleanupFailed || result.error || result.exitCode !== 0) return failure(1, result.error ?? "The isolated checks failed to return a receipt.");
    let receipt: unknown;
    try { receipt = JSON.parse(stdout); } catch { return failure(1, "Invalid isolated check receipt."); }
    const validated = z.array(checkResult).length(commands.length).safeParse(receipt);
    if (!validated.success) return failure(1, "Invalid isolated check receipt.");
    return commands.map((command, i) => ({ command, ...validated.data[i]!, sandbox }));
  } finally {
    if (!cleanupFailed) await rm(artifactDirectory, { recursive: true, force: true });
  }
}
