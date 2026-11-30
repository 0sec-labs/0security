#!/usr/bin/env node
// Guard: npm publishing happens in exactly one place. The `npm-publish` job of
// .github/workflows/release.yml publishes the thin wrapper packages that scripts/npm-pack.mjs
// generates from the release binaries. Everything else stays closed: no other workflow or job
// may publish, no token may exist anywhere, and every package.json in the repository stays
// private, so a workspace package can never be published by accident.
//
// The job must use npm trusted publishing (OIDC, `id-token: write`, no secrets), must stay
// behind the NPM_PUBLISH_ENABLED variable, and must run only for real releases.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const PUBLISH_WORKFLOW = ".github/workflows/release.yml";
export const PUBLISH_JOB = "npm-publish";

// Forbidden everywhere, including inside the publish job: nothing may carry an npm credential.
const CREDENTIAL_PATTERNS = [
  [/\bNPM_TOKEN\b/, "NPM_TOKEN"],
  [/\bNODE_AUTH_TOKEN\b/, "NODE_AUTH_TOKEN"],
  [/registry-url:/, "setup-node `registry-url` (publish auth)"],
  [/\bpnpm\s+publish\b/, "`pnpm publish`"],
  [/\byarn\s+(npm\s+)?publish\b/, "`yarn publish`"],
];
// Allowed only inside the publish job of the release workflow.
const PUBLISH_PATTERNS = [
  [/\bnpm\s+publish\b/, "`npm publish`"],
  [/--provenance\b/, "npm `--provenance`"],
  [/registry\.npmjs\.org/, "registry.npmjs.org"],
];
const PACKAGE_FORBIDDEN = ["publishConfig", "prepublishOnly", "prepack", "postpack", "files"];

/** The lines of one job (2-space indented key under `jobs:`), with their 1-based line numbers. */
function jobLines(text, job) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i]) || /^\S/.test(lines[i])) { end = i; break; }
  }
  return { first: start + 1, body: lines.slice(start, end) };
}

export function checkNoNpmPublish(root) {
  const errors = [];
  const wfDir = join(root, ".github/workflows");
  const workflows = existsSync(wfDir) ? readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(".github/workflows", f)) : [];

  for (const rel of workflows) {
    const text = readFileSync(join(root, rel), "utf8");
    const job = rel === PUBLISH_WORKFLOW ? jobLines(text, PUBLISH_JOB) : null;
    const insideJob = (index) => job !== null && index + 1 >= job.first && index + 1 < job.first + job.body.length;
    text.split("\n").forEach((line, i) => {
      if (line.trim().startsWith("#")) return;
      for (const [re, label] of CREDENTIAL_PATTERNS) {
        if (re.test(line)) errors.push(`${rel}:${i + 1}: ${label} is not allowed; npm publishes with trusted publishing and no credential.`);
      }
      for (const [re, label] of PUBLISH_PATTERNS) {
        if (re.test(line) && !insideJob(i)) {
          errors.push(`${rel}:${i + 1}: ${label} is only allowed in the \`${PUBLISH_JOB}\` job of ${PUBLISH_WORKFLOW}.`);
        }
      }
    });
    if (job) {
      const body = job.body.filter((line) => !line.trim().startsWith("#")).join("\n");
      if (!/^\s*environment:\s*npm-publish\s*$/m.test(body)) errors.push(`${rel}: the ${PUBLISH_JOB} job must run in the \`npm-publish\` deployment environment (reviewer gating is configured there).`);
      const verify = body.search(/cosign verify-blob\b/);
      if (verify === -1 || !/checksums\.txt\.sigstore\.json/.test(body) || !/--certificate-identity-regexp/.test(body) || !/--certificate-oidc-issuer/.test(body) || !/sigstore\/cosign-installer@/.test(body)) {
        errors.push(`${rel}: the ${PUBLISH_JOB} job must install cosign and \`cosign verify-blob\` checksums.txt against checksums.txt.sigstore.json with a pinned identity and issuer.`);
      } else if (verify > body.search(/scripts\/npm-pack\.mjs/)) {
        errors.push(`${rel}: the ${PUBLISH_JOB} job must verify the checksums signature before it runs scripts/npm-pack.mjs.`);
      }
      if (!/id-token:\s*write/.test(body)) errors.push(`${rel}: the ${PUBLISH_JOB} job needs \`id-token: write\` (trusted publishing).`);
      if (/\bsecrets\./.test(body)) errors.push(`${rel}: the ${PUBLISH_JOB} job must not use secrets; trusted publishing needs none.`);
      if (!/vars\.NPM_PUBLISH_ENABLED\s*==\s*'true'/.test(body)) errors.push(`${rel}: the ${PUBLISH_JOB} job must stay behind vars.NPM_PUBLISH_ENABLED == 'true'.`);
      if (!/startsWith\(github\.ref,\s*'refs\/tags\/'\)/.test(body) || !/!inputs\.dry_run/.test(body)) {
        errors.push(`${rel}: the ${PUBLISH_JOB} job must run only for a tag push or a non-dry-run dispatch.`);
      }
      // A manual dispatch runs the workflow file of the ref it is started from, so it must be restricted to main or a tag:
      // a writable branch with an edited copy of this workflow must never reach `npm publish` with id-token.
      if (!/workflow_dispatch'\s*&&\s*!inputs\.dry_run\s*&&\s*\(github\.ref\s*==\s*'refs\/heads\/main'\s*\|\|\s*startsWith\(github\.ref,\s*'refs\/tags\/'\)\)/.test(body)) {
        errors.push(`${rel}: the ${PUBLISH_JOB} job's manual dispatch must be limited to main or a tag (github.ref), never an arbitrary branch.`);
      }
    }
  }

  const pkgs = ["package.json", "enterprise/package.json"];
  const pdir = join(root, "packages");
  if (existsSync(pdir)) for (const d of readdirSync(pdir)) pkgs.push(join("packages", d, "package.json"));
  for (const rel of pkgs) {
    if (!existsSync(join(root, rel))) continue;
    const pkg = JSON.parse(readFileSync(join(root, rel), "utf8"));
    if (pkg.private !== true) errors.push(`${rel}: must set "private": true so it cannot be published.`);
    for (const key of [...PACKAGE_FORBIDDEN]) {
      if (key in pkg || (pkg.scripts && key in pkg.scripts)) errors.push(`${rel}: "${key}" only exists for npm publishing.`);
    }
    for (const name of Object.keys(pkg.scripts ?? {})) {
      if (/^release:npm|^publish/.test(name)) errors.push(`${rel}: script "${name}" publishes to npm.`);
    }
  }
  // The published packages are generated by scripts/npm-pack.mjs; none may be checked in.
  if (existsSync(join(root, "packaging/npm/package.json"))) errors.push("packaging/npm/package.json: the npm packages are generated, not checked in.");
  return errors;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const root = process.argv[2] ?? join(import.meta.dirname, "..");
  const errors = checkNoNpmPublish(root);
  if (errors.length) {
    for (const e of errors) console.error(`check-no-npm-publish: ${e}`);
    process.exit(1);
  }
  console.log("check-no-npm-publish: ok");
}
