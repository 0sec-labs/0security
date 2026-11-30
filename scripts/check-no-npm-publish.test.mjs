import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkNoNpmPublish } from "./check-no-npm-publish.mjs";

const GOOD_JOB = `  npm-publish:
    needs: [release]
    if: \${{ vars.NPM_PUBLISH_ENABLED == 'true' && ((github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')) || (github.event_name == 'workflow_dispatch' && !inputs.dry_run && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/')))) }}
    environment: npm-publish
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: sigstore/cosign-installer@756fe2d284c7292c4e9b62c8a28f1e5629c59532
      - run: |
          cosign verify-blob --bundle checksums.txt.sigstore.json \\
            --certificate-identity-regexp "$IDENTITY" \\
            --certificate-oidc-issuer "$ISSUER" checksums.txt
      - run: node scripts/npm-pack.mjs --dist dist-bin --out npm-out
      - run: npm publish "$dir" --provenance --access public
`;

function repo(files, pkg = { name: "x", private: true }) {
  const root = mkdtempSync(join(tmpdir(), "no-npm-"));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ".github/workflows", name), text);
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  return root;
}
const release = (extraJobs = "", job = GOOD_JOB) => `jobs:\n  build:\n    steps:\n      - run: pnpm install\n${job}${extraJobs}`;

test("clean repo passes", () => {
  assert.deepEqual(checkNoNpmPublish(repo({ "r.yml": "jobs:\n  a:\n    steps:\n      - run: pnpm install\n" })), []);
});

test("the npm-publish job of release.yml may publish with provenance", () => {
  assert.deepEqual(checkNoNpmPublish(repo({ "release.yml": release() })), []);
});

test("npm publish anywhere else is rejected: another job, another workflow", () => {
  const otherJob = release("  other:\n    steps:\n      - run: npm publish\n");
  assert.equal(checkNoNpmPublish(repo({ "release.yml": otherJob })).length, 1);
  assert.equal(checkNoNpmPublish(repo({ "main.yml": GOOD_JOB })).filter((e) => e.includes("only allowed")).length, 2);
});

test("tokens and registry auth are rejected even inside the publish job", () => {
  const withToken = GOOD_JOB.replace("steps:", "env:\n      NODE_AUTH_TOKEN: x\n    steps:");
  const errors = checkNoNpmPublish(repo({ "release.yml": release("", withToken) }));
  assert.ok(errors.some((e) => e.includes("NODE_AUTH_TOKEN")));
  assert.ok(checkNoNpmPublish(repo({ "r.yml": "      - uses: actions/setup-node@x\n        with:\n          registry-url: https://registry.npmjs.org\n" })).length >= 2);
});

test("the publish job must use trusted publishing, no secrets, the enable variable and real releases only", () => {
  const without = (pattern) => checkNoNpmPublish(repo({ "release.yml": release("", GOOD_JOB.replace(pattern, "")) }));
  assert.ok(without("      id-token: write\n").some((e) => e.includes("id-token: write")));
  assert.ok(without("vars.NPM_PUBLISH_ENABLED == 'true' && ").some((e) => e.includes("NPM_PUBLISH_ENABLED")));
  assert.ok(without(" || (github.event_name == 'workflow_dispatch' && !inputs.dry_run && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/')))").some((e) => e.includes("only for a tag push")));
  // The manual dispatch arm must name main or a tag: dropping the ref restriction is an error.
  assert.ok(without(" && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/'))").some((e) => e.includes("limited to main or a tag")));
  const withSecret = GOOD_JOB.replace("steps:", "env:\n      X: ${{ secrets.ANYTHING }}\n    steps:");
  assert.ok(checkNoNpmPublish(repo({ "release.yml": release("", withSecret) })).some((e) => e.includes("must not use secrets")));
});

test("the publish job must verify the checksums signature before packing, in the npm-publish environment", () => {
  const errorsFor = (job) => checkNoNpmPublish(repo({ "release.yml": release("", job) }));
  const cosignRun = /      - run: \|\n          cosign verify-blob[\s\S]*?checksums\.txt\n/;
  assert.ok(errorsFor(GOOD_JOB.replace(cosignRun, "")).some((e) => e.includes("cosign")));
  assert.ok(errorsFor(GOOD_JOB.replace("      - uses: sigstore/cosign-installer@756fe2d284c7292c4e9b62c8a28f1e5629c59532\n", "")).some((e) => e.includes("cosign")));
  assert.ok(errorsFor(GOOD_JOB.replace("            --certificate-identity-regexp \"$IDENTITY\" \\\n", "")).some((e) => e.includes("cosign")));
  assert.ok(errorsFor(GOOD_JOB.replace("            --certificate-oidc-issuer \"$ISSUER\" ", "            ")).some((e) => e.includes("cosign")));
  assert.ok(errorsFor(GOOD_JOB.replace("checksums.txt.sigstore.json", "other.json")).some((e) => e.includes("cosign")));
  assert.ok(errorsFor(GOOD_JOB.replace("    environment: npm-publish\n", "")).some((e) => e.includes("npm-publish` deployment environment")));
  const reordered = GOOD_JOB.replace(cosignRun, "").replace("      - run: npm publish", "      - run: cosign verify-blob --bundle checksums.txt.sigstore.json --certificate-identity-regexp x --certificate-oidc-issuer y checksums.txt\n      - run: npm publish");
  assert.ok(errorsFor(reordered).some((e) => e.includes("before it runs")));
  // A commented-out verification does not count.
  assert.ok(errorsFor(GOOD_JOB.replace(/cosign verify-blob/, "# cosign verify-blob").replace("      - run: |\n          # cosign", "      # - run: |\n          # cosign")).length > 0);
});

test("comments are ignored", () => {
  assert.deepEqual(checkNoNpmPublish(repo({ "r.yml": "# we publish with npm publish --provenance from the release job\n" })), []);
});

test("non-private package and publishing fields are rejected", () => {
  const e = checkNoNpmPublish(repo({ "r.yml": "a: b\n" }, { name: "x", publishConfig: {}, files: ["dist"] }));
  assert.equal(e.length, 3);
});

test("a checked-in manifest for the published packages is rejected", () => {
  const root = repo({ "r.yml": "a: b\n" });
  mkdirSync(join(root, "packaging/npm"), { recursive: true });
  writeFileSync(join(root, "packaging/npm/package.json"), "{}");
  assert.ok(checkNoNpmPublish(root).some((e) => e.includes("generated, not checked in")));
});

test("this repository passes", () => {
  assert.deepEqual(checkNoNpmPublish(join(import.meta.dirname, "..")), []);
});
