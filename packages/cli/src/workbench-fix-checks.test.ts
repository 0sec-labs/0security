import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSmolvmWorkbench } from "@0/engine";
import { expect, it, vi } from "vitest";
import { runWorkbenchFixChecks } from "./workbench-fix-checks.js";
import type { WorkbenchConfig } from "./workbench.js";

vi.mock("@0/engine", () => ({ runSmolvmWorkbench: vi.fn() }));

const posixTest = process.platform === "win32" ? it.skip : it;
posixTest.each([false, true])("binds offline checks to the approved source bytes (check modifies source=%s)", async mutate => {
  const folder = await mkdtemp(join(tmpdir(), "0-check-source-"));
  const config: WorkbenchConfig = {
    stateRoot: folder, image: "/approved-image.tar", imageDigest: "sha256:" + "a".repeat(64),
    schemaVersion: 1, providers: ["openai"], github: false, cpus: 2, memoryMb: 4096, storageGb: 8,
  };
  const text = "fixed\n";
  const files = { "config.txt": createHash("sha256").update(text).digest("hex") };
  const command = mutate ? "printf changed > config.txt" : "cat config.txt";
  try {
    await writeFile(join(folder, "config.txt"), text);
    vi.mocked(runSmolvmWorkbench).mockImplementation(async options => {
      expect(options).toMatchObject({ network: false, workspaceMode: "snapshot" });
      expect(options.readOnlyMounts).toBeUndefined();
      const child = spawnSync(process.execPath, options.command.slice(1), {
        cwd: folder, input: options.transport?.initialInput, encoding: "utf8",
      });
      options.transport?.onStdout(child.stdout);
      return { exitCode: child.status, timedOut: false, cleanupFailed: false };
    });
    const result = runWorkbenchFixChecks(config, folder, [command], files);
    if (mutate) await expect(result).rejects.toThrow(/differs from the approved Pi fix/);
    else await expect(result).resolves.toEqual([{ command, output: text, code: 0, sandbox: "SmolVM, network off" }]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
