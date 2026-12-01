import type { SarifOptions } from "@0/engine";
import { UsageError } from "./commands/output.js";

/** The SARIF options a command was given: `--sarif-unlocated skip|repo-root`. The anchor is README.md at line 1, marked synthetic in the result. */
export function sarifOptions(mode: string | undefined): SarifOptions {
  if (mode === undefined || mode === "skip") return { unlocated: "skip" };
  if (mode !== "repo-root") throw new UsageError("--sarif-unlocated must be skip or repo-root.");
  return { unlocated: "repo-root", anchorPath: "README.md" };
}
