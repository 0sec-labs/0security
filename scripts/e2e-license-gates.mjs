#!/usr/bin/env node
// E2E license gate verification on a CLI bundle that trusts the checked-in test key (#1063)
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_KEY_PATH = join(REPO_ROOT, "enterprise", "test-vectors", "e2e-test-key.json");
const PRINT_TOKEN = process.argv[2] === "--print-token";
// A CLI bundle built with ZERO_E2E_TEST_LICENSE=1 (scripts/bundle-cli.mjs), run with this Node.js.
const BUNDLE_DIR = resolve(REPO_ROOT, !PRINT_TOKEN && process.argv[2] ? process.argv[2] : "dist-e2e-license");
const BUNDLE = join(BUNDLE_DIR, "0.js");

function buildTestBundle() {
  if (existsSync(BUNDLE)) return;
  console.log("Building the test-key bundle (ZERO_E2E_TEST_LICENSE=1)...");
  const env = { ...process.env, ZERO_E2E_TEST_LICENSE: "1", ZERO_BUNDLE_OUTDIR: BUNDLE_DIR };
  delete env.ZERO_RELEASE_SENTRY_DSN;
  delete env.ZERO_RELEASE_POSTHOG_KEY;
  execFileSync(process.execPath, ["scripts/bundle-cli.mjs"], { cwd: REPO_ROOT, env, stdio: "inherit" });
  execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: BUNDLE_DIR, stdio: "inherit" });
  if (!existsSync(BUNDLE)) throw new Error(`Test bundle not created at ${BUNDLE}`);
}

async function buildTestToken() {
  // Use the real issuing tool's payload builder, so the token has exactly the shape a customer key has.
  const { buildV2Payload, signToken } = await import(pathToFileURL(join(REPO_ROOT, "enterprise", "tools", "license-lib.mjs")).href);
  const keyData = JSON.parse(readFileSync(TEST_KEY_PATH, "utf8"));
  const issuedAt = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const payload = buildV2Payload(
    { customer: "test-org", tenant: "test-org", plan: "team", seats: 12, aud: ["cli"], term: "monthly", kid: keyData.kid,
      entitlements: { "audit-export": {}, "siem-push": {}, "bitbucket-native": {}, rbac: {} } },
    { issuedAt, id: "lic_e2etest", kid: keyData.kid },
  );
  return signToken(payload, createPrivateKey(keyData.privateKeyPem));
}

function runBin(bundle, args, env, input) {
  return spawnSync(process.execPath, [bundle, ...args], { env, input, encoding: "utf8" });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  buildTestBundle();
  const token = await buildTestToken();
  const scratch = mkdtempSync(join(tmpdir(), "0-license-e2e-"));
  const baseEnv = { ...process.env, HOME: scratch, ZERO_DATA_DIR: scratch, DO_NOT_TRACK: "1" };
  delete baseEnv.ZERO_LICENSE;
  delete baseEnv.ZERO_LICENSE_FILE;
  const licensedEnv = { ...baseEnv, ZERO_LICENSE: token };

  try {
    // 1. license status --json
    const statusOk = runBin(BUNDLE, ["license", "status", "--json"], licensedEnv);
    assert(statusOk.status === 0, `license status failed: ${statusOk.stderr}`);
    const verdict = JSON.parse(statusOk.stdout);
    assert(verdict.state === "valid", `Expected state 'valid', got '${verdict.state}'`);
    assert(verdict.seats === 12, `Expected seats=12, got ${verdict.seats}`);
    for (const f of ["audit-export", "siem-push", "bitbucket-native", "rbac"]) {
      assert(verdict.features?.includes(f), `Missing licensed feature: ${f}`);
    }

    const statusFree = runBin(BUNDLE, ["license", "status", "--json"], baseEnv);
    const freeVerdict = JSON.parse(statusFree.stdout);
    assert(freeVerdict.state === "none", `Expected unlicensed state 'none', got '${freeVerdict.state}'`);

    // 2. audit-export gate (the command lives under `config`)
    const auditFree = runBin(BUNDLE, ["config", "audit-export", "--limit", "1"], baseEnv);
    assert(auditFree.status !== 0 && /needs an enterprise license/.test(auditFree.stderr), `audit-export should be refused without a license: ${auditFree.stderr}`);
    const auditOk = runBin(BUNDLE, ["config", "audit-export", "--limit", "1"], licensedEnv);
    assert(auditOk.status === 0, `audit-export should succeed with license: ${auditOk.stderr}`);

    // 3. bitbucket-native gate: with a license the command gets past the gate and asks for a token (no network call is made)
    const bbArgs = ["sentinels", "bitbucket", "review", "--pr", "1", "--platform", "cloud", "--repo", "a/b", "--checkout", scratch];
    const bbFree = runBin(BUNDLE, bbArgs, baseEnv);
    assert(bbFree.status !== 0 && /bitbucket-native: .*needs an enterprise license/.test(bbFree.stderr + bbFree.stdout), `bitbucket-native should refuse without license: ${bbFree.stderr}`);
    const bbOk = runBin(BUNDLE, bbArgs, { ...licensedEnv, BITBUCKET_TOKEN: "" });
    assert(bbOk.status !== 0 && /BITBUCKET_TOKEN/.test(bbOk.stderr + bbOk.stdout) && !/enterprise license/.test(bbOk.stderr + bbOk.stdout), `bitbucket-native should pass the license gate: ${bbOk.stderr}`);

    // 4. team seats > 5 gate (6 accounts in total with seats=12)
    const teamCfg = join(scratch, "team.json");
    const initRes = runBin(BUNDLE, ["config", "team", "init", "--config", teamCfg, "--name", "TestTeam", "--owner", "u1", "--display-name", "User 1"], licensedEnv, "Password123!\n");
    assert(initRes.status === 0, `team init failed: ${initRes.stderr}`);
    const addUser = (n, env) => runBin(BUNDLE, ["config", "team", "add-user", "--config", teamCfg, "--user", `u${n}`, "--display-name", `User ${n}`, "--role", "editor"], env, "Password123!\n");
    for (let i = 2; i <= 5; i++) assert(addUser(i, licensedEnv).status === 0, `team add-user u${i} failed`);
    const sixthFree = addUser(6, baseEnv);
    assert(sixthFree.status !== 0 && /free team server holds up to 5/.test(sixthFree.stderr), `6th team seat should be refused without license: ${sixthFree.stderr}`);
    const sixthOk = addUser(6, licensedEnv);
    assert(sixthOk.status === 0, `6th team seat should succeed with seats=12 license: ${sixthOk.stderr}`);

    console.log("PASS: license gates verified on the test-key bundle (entitlements incl. siem-push via license status, audit-export, bitbucket-native, team seats > 5)");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (PRINT_TOKEN) console.log(await buildTestToken());
else await main();
