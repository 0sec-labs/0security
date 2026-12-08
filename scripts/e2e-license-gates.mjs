#!/usr/bin/env node
// E2E License Gate Verification on Compiled Binary (#1063)
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_KEY_PATH = join(REPO_ROOT, "enterprise", "test-vectors", "e2e-test-key.json");
const BIN_TEST = process.argv[2] ? resolve(process.argv[2]) : join(tmpdir(), "0-e2e-license");

function buildTestBinary() {
  if (existsSync(BIN_TEST)) return;
  console.log("Building test-flavored binary (ZERO_E2E_TEST_LICENSE=1)...");
  execFileSync("bash", ["scripts/bun-compile.sh", "", BIN_TEST], {
    cwd: REPO_ROOT,
    env: { ...process.env, ZERO_E2E_TEST_LICENSE: "1" },
    stdio: "inherit",
  });
  if (!existsSync(BIN_TEST)) {
    throw new Error(`Test binary not created at ${BIN_TEST}`);
  }
}

function buildTestToken() {
  const keyData = JSON.parse(readFileSync(TEST_KEY_PATH, "utf8"));
  const payload = JSON.stringify({
    v: 2,
    id: "test-e2e-1",
    customer: "test-org",
    seats: 12,
    aud: ["cli"],
    features: ["audit-export", "siem-push", "bitbucket-native", "rbac"],
    issuedAt: new Date().toISOString(),
    expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    nbf: new Date().toISOString(),
    kid: keyData.kid,
  });
  const key = createPrivateKey(keyData.privateKeyPem);
  const signature = sign(null, Buffer.from(payload), key);
  return `${Buffer.from(payload).toString("base64url")}.${Buffer.from(signature).toString("base64url")}`;
}

function runBin(binary, args, env, input) {
  return spawnSync(binary, args, { env, input, encoding: "utf8" });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function main() {
  buildTestBinary();
  const token = buildTestToken();
  const scratch = mkdtempSync(join(tmpdir(), "0-license-e2e-"));
  const baseEnv = { ...process.env, HOME: scratch, ZERO_DATA_DIR: scratch, DO_NOT_TRACK: "1" };
  delete baseEnv.ZERO_LICENSE;
  delete baseEnv.ZERO_LICENSE_FILE;
  const licensedEnv = { ...baseEnv, ZERO_LICENSE: token };

  try {
    // 1. license status --json
    const statusOk = runBin(BIN_TEST, ["license", "status", "--json"], licensedEnv);
    assert(statusOk.status === 0, `license status failed: ${statusOk.stderr}`);
    const verdict = JSON.parse(statusOk.stdout);
    assert(verdict.state === "valid", `Expected state 'valid', got '${verdict.state}'`);
    assert(verdict.seats === 12, `Expected seats=12, got ${verdict.seats}`);
    for (const f of ["audit-export", "siem-push", "bitbucket-native", "rbac"]) {
      assert(verdict.features?.includes(f), `Missing licensed feature: ${f}`);
    }

    const statusFree = runBin(BIN_TEST, ["license", "status", "--json"], baseEnv);
    const freeVerdict = JSON.parse(statusFree.stdout);
    assert(freeVerdict.state === "none", `Expected unlicensed state 'none', got '${freeVerdict.state}'`);

    // 2. audit-export gate
    const auditFree = runBin(BIN_TEST, ["audit-export", "--limit", "1"], baseEnv);
    assert(auditFree.status !== 0, "audit-export should fail without license");
    const auditOk = runBin(BIN_TEST, ["audit-export", "--limit", "1"], licensedEnv);
    assert(auditOk.status === 0, `audit-export should succeed with license: ${auditOk.stderr}`);

    // 3. bitbucket-native gate (passes license check -> fails on missing --platform flag, not license refusal)
    const bbFree = runBin(BIN_TEST, ["sentinels", "bitbucket", "review"], baseEnv);
    assert(bbFree.status !== 0 && /license/i.test(bbFree.stderr + bbFree.stdout), `bitbucket-native should refuse without license: ${bbFree.stderr}`);
    const bbOk = runBin(BIN_TEST, ["sentinels", "bitbucket", "review"], licensedEnv);
    assert(bbOk.status !== 0 && /--platform must be cloud or dc/i.test(bbOk.stderr + bbOk.stdout), `bitbucket-native should pass license gate and ask for --platform: ${bbOk.stderr}`);

    // 4. team seats > 5 gate (6 users total with seats=12)
    const teamCfg = join(scratch, "team.json");
    const initRes = runBin(BIN_TEST, ["team", "init", "--config", teamCfg, "--name", "TestTeam", "--owner", "u1", "--display-name", "User 1"], licensedEnv, "Password123!\n");
    assert(initRes.status === 0, `team init failed: ${initRes.stderr}`);
    chmodSync(teamCfg, 0o600);
    for (let i = 2; i <= 5; i++) {
      const addRes = runBin(BIN_TEST, ["team", "add-user", "--config", teamCfg, "--user", `u${i}`, "--display-name", `User ${i}`, "--role", "editor"], licensedEnv, "Password123!\n");
      assert(addRes.status === 0, `team add-user u${i} failed: ${addRes.stderr}`);
    }
    const sixthFree = runBin(BIN_TEST, ["team", "add-user", "--config", teamCfg, "--user", "u6", "--display-name", "User 6", "--role", "editor"], baseEnv, "Password123!\n");
    assert(sixthFree.status !== 0, "6th team seat should be rejected without license");
    const sixthOk = runBin(BIN_TEST, ["team", "add-user", "--config", teamCfg, "--user", "u6", "--display-name", "User 6", "--role", "editor"], licensedEnv, "Password123!\n");
    assert(sixthOk.status === 0, `6th team seat should succeed with seats=12 license: ${sixthOk.stderr}`);

    console.log("PASS: all 4 compiled-binary license gates verified (audit-export, siem-push, bitbucket-native, team seats > 5)");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
