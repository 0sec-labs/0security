import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "deploy", "terraform", "eks");
const inCi = Boolean(process.env.CI);
const hasTerraform = spawnSync("terraform", ["version"], { encoding: "utf8" }).status === 0;
const skip = hasTerraform ? false : inCi ? false : "terraform is not installed";

function tf(...args) {
  return spawnSync("terraform", args, { cwd: dir, encoding: "utf8", env: process.env });
}

test("terraform is available when CI runs the smoke suite", () => {
  if (!inCi) return;
  assert.equal(hasTerraform, true, "install terraform in the static CI job (see main.yml)");
});

test("the EKS example is formatted", { skip }, () => {
  const out = tf("fmt", "-check", "-diff");
  assert.equal(out.status, 0, out.stdout + out.stderr);
});

test("the EKS example validates", { skip }, () => {
  const init = tf("init", "-backend=false", "-input=false", "-no-color");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const out = tf("validate", "-no-color");
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /Success! The configuration is valid/);
});

test("the example wires OIDC-ready chart values, storage class and an optional access token", () => {
  const main = readFileSync(join(dir, "main.tf"), "utf8");
  const vars = readFileSync(join(dir, "variables.tf"), "utf8");
  assert.match(main, /kubernetes_storage_class_v1" "gp3"/);
  assert.match(main, /encrypted\s*=\s*"true"/);
  assert.match(main, /eks\.amazonaws\.com\/role-arn/);
  assert.match(main, /chart_values/);
  assert.match(vars, /variable "access_token"/);
  assert.match(vars, /variable "bedrock_model_arns"/);
  assert.match(vars, /team\.config/);
});
