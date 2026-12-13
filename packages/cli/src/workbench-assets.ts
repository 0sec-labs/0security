import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { embeddedWorkbenchCli } from "./workbench-cli.generated.js";

let extractedWorkbenchCli: string | undefined;

function unpackEmbeddedWorkbenchCli(archive: string): string {
  if (extractedWorkbenchCli) return extractedWorkbenchCli;
  // SmolVM refuses mounts under /private/var, where macOS normally sets TMPDIR.
  const tempRoot = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const directory = mkdtempSync(join(tempRoot, "0-workbench-cli-"));
  const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
  const remove = () => rmSync(directory, { recursive: true, force: true });
  try {
    execFileSync(tarBin, ["-xzf", "-", "-C", directory], {
      input: Buffer.from(archive, "base64"), stdio: ["pipe", "ignore", "pipe"],
    });
    if (!lstatSync(join(directory, "0.js")).isFile()) throw new Error("Embedded workbench CLI entry is invalid.");
    extractedWorkbenchCli = realpathSync(directory);
    process.once("exit", remove);
    return extractedWorkbenchCli;
  } catch (error) {
    remove();
    throw new Error("Could not unpack the embedded workbench CLI distribution.", { cause: error });
  }
}

/** Mount the running distribution, rather than trusting an older image's bundled CLI. */
export function currentWorkbenchAssets(moduleUrl: string = import.meta.url, executablePath: string = process.execPath): { cliDist: string } {
  if (moduleUrl.includes("/$bunfs/")) {
    if (embeddedWorkbenchCli) return { cliDist: unpackEmbeddedWorkbenchCli(embeddedWorkbenchCli) };
    const candidate = join(dirname(executablePath), "..", "lib", "workbench-cli");
    const entry = join(candidate, "0.js");
    if (existsSync(entry) && lstatSync(entry).isFile() && !lstatSync(entry).isSymbolicLink()) return { cliDist: realpathSync(candidate) };
  } else {
    let directory = dirname(fileURLToPath(moduleUrl));
    for (let depth = 0; depth < 5; depth++) {
      for (const candidate of [directory, join(directory, "dist")]) {
        const entry = join(candidate, "0.js");
        if (existsSync(entry) && lstatSync(entry).isFile() && !lstatSync(entry).isSymbolicLink()) return { cliDist: realpathSync(candidate) };
      }
      const parent = dirname(directory); if (parent === directory) break; directory = parent;
    }
  }
  throw new Error("Current workbench CLI distribution is unavailable. Build/install the current CLI bundle before isolated execution; an older image CLI is not used.");
}
