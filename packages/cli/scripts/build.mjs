import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// Emit only the command/web dependency graph. Retired renderer artifacts from an
// earlier checkout must not linger in a production package after an incremental build.
rmSync(new URL("../dist/", import.meta.url), { recursive: true, force: true });
execFileSync(process.execPath, [join(dirname(require.resolve("typescript/package.json")), "bin", "tsc"), "-p", fileURLToPath(new URL("../tsconfig.build.json", import.meta.url))], { stdio: "inherit" });

// The honeypot that `--isolation docker` runs in its own container: one self-contained file, found next to the CLI at dist/isolation/honeypot.mjs.
const { buildIsolationHoneypot } = await import("../../../scripts/build-isolation-honeypot.mjs");
await buildIsolationHoneypot(fileURLToPath(new URL("../dist/isolation/honeypot.mjs", import.meta.url)));
