/** Build a private, dependency-free npm preview of the same TypeScript check the CLI uses. */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = join(root, "artifacts");
const stage = mkdtempSync(join(tmpdir(), "local-doctor-"));
try {
  mkdirSync(out, { recursive: true });
  await build({
    absWorkingDir: root,
    stdin: {
      contents: `import { localDoctorMain } from "./packages/cli/src/local-doctor.ts";
const args = process.argv.slice(2);
process.exitCode = await localDoctorMain(args.length ? args : ["--help"], "0-local-doctor");`,
      resolveDir: root,
    },
    outfile: join(stage, "doctor.mjs"), platform: "node", target: "node24", format: "esm", bundle: true,
    banner: { js: "#!/usr/bin/env node" },
  });
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "0security-local-doctor", version: "0.0.0-preview.4", private: true,
    engines: { node: ">=24" }, type: "module", bin: { "0-local-doctor": "doctor.mjs" },
  }, null, 2));
  copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
  writeFileSync(join(stage, "README.md"), `# 0 local doctor

Run \`0-local-doctor --local --setup\` first. This provisions the default LiteLLM SDK in a separate Python 3.12 environment with uv.
Setup can download dependencies. Set \`ZERO_OFFLINE=1\` to require a local cache. No Python runs at npm install time.
Only synthetic model verification uses this SDK. It starts on demand and exits after the reply.
Use \`--direct\` with verification to skip LiteLLM. A separate HTTP proxy is unnecessary.

Run \`0-local-doctor --offline\` for hardware and runtime inventory.
Run \`0-local-doctor --local\` to check the Ollama and LM Studio loopback model lists.
For another OpenAI-compatible local server, add \`--endpoint http://127.0.0.1:PORT/v1\`.
Add \`--verify MODEL_ID\` with an explicit endpoint only after confirming the server runs locally.
Verification sends one synthetic prompt. A local server can forward it elsewhere.
Use \`--local --guide\` to suggest a locally installed Ollama model. The size filter uses half of total RAM as a rough limit.
Use \`--local --gateway\` for an existing proxy at loopback port 4000. Probes send no credentials.
Use \`--local --pull NAME:TAG\` to preview an Ollama download. Adding \`--confirm-download\` authorizes registry access and local disk use.
Use \`--json\` for machine-readable output. Exit 0 means the requested check succeeded, 1 means it failed and 2 means invalid arguments.
`);
  execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--offline", "--ignore-scripts", "--pack-destination", out], { cwd: stage, stdio: "inherit" });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
