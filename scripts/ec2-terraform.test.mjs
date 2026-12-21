import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "deploy", "terraform", "ec2-reference");
const template = join(dir, "cloud-init.sh.tftpl");
const teardown = join(dir, "teardown.sh");
const inCi = Boolean(process.env.CI);
const hasTerraform = spawnSync("terraform", ["version"], { encoding: "utf8" }).status === 0;
const skip = hasTerraform ? false : inCi ? false : "terraform is not installed";
const hasShellcheck = spawnSync("shellcheck", ["--version"], { encoding: "utf8" }).status === 0;

// The values main.tf passes to templatefile(), with sample inputs.
const VARS = {
  domain: "zero.example.com",
  release_tag: "v0.50.0",
  install_method: "source",
  region: "eu-central-1",
  ssm_prefix: "/zero/",
  data_volume_id: "vol-0123456789abcdef0",
  team_json_b64: Buffer.from('{"workspace":{"id":"reference"}}').toString("base64"),
};

function tf(...args) {
  return spawnSync("terraform", args, { cwd: dir, encoding: "utf8", env: process.env });
}

/** Renders the template like templatefile() for the plain ${name} interpolations it uses. */
function render(vars = VARS) {
  const text = readFileSync(template, "utf8");
  assert.doesNotMatch(text, /%\{/, "the start script uses no template directives");
  return text.replace(/\$\$\{|\$\{([^}]*)\}/g, (match, name) => {
    if (match === "$${") return "${";
    assert.ok(Object.hasOwn(vars, name), `unknown template variable \${${name}}`);
    return vars[name];
  });
}

function withRendered(fn) {
  const work = mkdtempSync(join(tmpdir(), "0-ec2-tf-"));
  try {
    const file = join(work, "cloud-init.sh");
    writeFileSync(file, render());
    return fn(file);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

test("terraform is available when CI runs the smoke suite", () => {
  if (!inCi) return;
  assert.equal(hasTerraform, true, "install terraform in the static CI job (see main.yml)");
});

test("the EC2 reference is formatted", { skip }, () => {
  const out = tf("fmt", "-check", "-diff");
  assert.equal(out.status, 0, out.stdout + out.stderr);
});

test("the EC2 reference validates", { skip }, () => {
  const init = tf("init", "-backend=false", "-input=false", "-no-color");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const out = tf("validate", "-no-color");
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /Success! The configuration is valid/);
});

test("terraform renders the start script the same way this test does", { skip }, () => {
  const work = mkdtempSync(join(tmpdir(), "0-ec2-console-"));
  try {
    const args = Object.entries(VARS).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ");
    const out = spawnSync("terraform", ["console"], { cwd: work, encoding: "utf8", input: `base64encode(templatefile(${JSON.stringify(template)}, { ${args} }))\n` });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    const rendered = Buffer.from(JSON.parse(out.stdout.trim()), "base64").toString("utf8");
    assert.equal(rendered, render());
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("the rendered start script and teardown.sh parse with bash", () => {
  withRendered((file) => {
    const out = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
  });
  const out = spawnSync("bash", ["-n", teardown], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
});

test("the rendered start script and teardown.sh pass shellcheck", { skip: hasShellcheck ? false : "shellcheck is not installed" }, () => {
  withRendered((file) => {
    const out = spawnSync("shellcheck", ["-s", "bash", file], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stdout + out.stderr);
  });
  const out = spawnSync("shellcheck", [teardown], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stdout + out.stderr);
});

test("telemetry is off, volumes are encrypted and IMDSv2 is required", () => {
  const main = readFileSync(join(dir, "main.tf"), "utf8");
  const script = render();
  assert.match(script, /^DO_NOT_TRACK=1$/m);
  assert.match(main, /root_block_device\s*\{[^}]*encrypted\s*=\s*true/);
  assert.match(main, /resource "aws_ebs_volume" "data"\s*\{[^}]*encrypted\s*=\s*true/);
  assert.match(main, /metadata_options\s*\{[^}]*http_tokens\s*=\s*"required"/);
  assert.doesNotMatch(main, /encrypted\s*=\s*false/);
});

test("release_tag has no default, secrets come from SSM and the role reads only that path", () => {
  const vars = readFileSync(join(dir, "variables.tf"), "utf8");
  const main = readFileSync(join(dir, "main.tf"), "utf8");
  const releaseTag = /variable "release_tag" \{([\s\S]*?)\n\}/.exec(vars)?.[1] ?? "";
  assert.ok(releaseTag, "variables.tf declares release_tag");
  assert.doesNotMatch(releaseTag, /^\s*default\s*=/m);
  assert.match(releaseTag, /v0\.49\.0/);
  assert.match(render(), /aws ssm get-parameters-by-path --region "\$REGION" --path "\$SSM_PREFIX"/);
  assert.match(main, /Resource = local\.parameter_arn/);
  assert.match(main, /ssm:GetParametersByPath/);
});

test("teardown.sh exports the audit log, destroys, deletes the parameters and stops on errors", () => {
  const text = readFileSync(teardown, "utf8");
  assert.match(text, /^set -euo pipefail$/m);
  assert.match(text, /export-audit\.sh/);
  assert.match(text, /terraform -chdir="\$HERE" destroy/);
  assert.match(text, /aws ssm delete-parameters/);
  const steps = ["export-audit.sh", "destroy \"$", "delete-parameters"].map((needle) => text.indexOf(needle));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps, "export, then destroy, then delete the parameters");
  assert.match(render(), /cat > export-audit\.sh/);
});

// Stubs for terraform and the AWS CLI: the "instance" is a folder, Run Command runs the command locally against it.
function teardownFixture() {
  const work = mkdtempSync(join(tmpdir(), "0-ec2-teardown-"));
  const tools = join(work, "tools");
  const data = join(work, "data");
  for (const d of [tools, data, join(work, "calls")]) spawnSync("mkdir", ["-p", d]);
  const lines = Array.from({ length: 800 }, (_, i) => JSON.stringify({ id: i + 1, action: "access.login", detail: { kind: "sso", n: randomBytes(16).toString("hex") } }));
  const ndjson = `${lines.join("\n")}\n`;
  writeFileSync(join(work, "state.json"), JSON.stringify({ instance_id: "i-0abc", region: "eu-central-1", ssm_prefix: "/zero/" }));
  writeFileSync(join(work, "params"), "/zero/ZERO_ACCESS_TOKEN\n/zero/ZERO_TEAM_OIDC_SECRET\n/zero/OPENAI_API_KEY\n");
  writeFileSync(join(work, "audit.ndjson"), ndjson);
  writeFileSync(join(tools, "terraform"), `#!/usr/bin/env node
const fs = require("node:fs");
const state = ${JSON.stringify(join(work, "state.json"))};
const args = process.argv.slice(2).filter((a) => !a.startsWith("-chdir="));
fs.appendFileSync(${JSON.stringify(join(work, "terraform.log"))}, args.join(" ") + "\\n");
if (args[0] === "output") {
  if (!fs.existsSync(state)) process.exit(1);
  const value = JSON.parse(fs.readFileSync(state, "utf8"))[args.at(-1)];
  if (value === undefined) process.exit(1);
  process.stdout.write(value);
} else if (args[0] === "destroy") {
  if (process.env.FAIL_DESTROY) process.exit(1);
  fs.rmSync(state, { force: true });
}
`, { mode: 0o755 });
  writeFileSync(join(tools, "aws"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const zlib = require("node:zlib");
const work = ${JSON.stringify(work)};
const args = process.argv.slice(2);
const opt = (name) => args[args.indexOf(name) + 1];
const sub = args[1];
if (sub === "send-command") {
  const id = "cmd-" + fs.readdirSync(work + "/calls").length;
  fs.writeFileSync(work + "/calls/" + id, JSON.parse(opt("--parameters")).commands[0]);
  process.stdout.write(id + "\\n");
} else if (sub === "get-command-invocation") {
  if (opt("--query") === "Status") { process.stdout.write("Success\\n"); process.exit(0); }
  const command = fs.readFileSync(work + "/calls/" + opt("--command-id"), "utf8");
  if (command === "/opt/zero/export-audit.sh") {
    const raw = fs.readFileSync(work + "/audit.ndjson");
    const b64 = zlib.gzipSync(raw).toString("base64");
    fs.writeFileSync(work + "/data/audit-final.ndjson.gz.b64", b64);
    const sha = require("node:crypto").createHash("sha256").update(raw).digest("hex");
    process.stdout.write("size " + b64.length + " sha256 " + sha + "\\n");
  } else {
    if (process.env.FAIL_COPY && command.includes("+20001")) process.exit(255);
    process.stdout.write(execFileSync("sh", ["-c", command.replaceAll("/data/", work + "/data/")]) + "\\n");
  }
} else if (sub === "get-parameters-by-path") {
  const names = fs.readFileSync(work + "/params", "utf8").split("\\n").filter(Boolean);
  process.stdout.write((names.length ? names.join("\\t") : "None") + "\\n");
} else if (sub === "delete-parameters") {
  const gone = new Set(args.slice(args.indexOf("--names") + 1).filter((a) => a.startsWith("/")));
  const left = fs.readFileSync(work + "/params", "utf8").split("\\n").filter((n) => n && !gone.has(n));
  fs.writeFileSync(work + "/params", left.map((n) => n + "\\n").join(""));
}
`, { mode: 0o755 });
  const run = (extra = {}) => spawnSync("bash", [teardown, "--yes", "--out", join(work, "out")], {
    encoding: "utf8", env: { ...process.env, PATH: `${tools}:${process.env.PATH}`, TEARDOWN_MEMORY: join(work, "memory"), TEARDOWN_POLL_SECONDS: "0", ...extra },
  });
  return { work, ndjson, run };
}

test("teardown.sh copies the audit log in pieces, destroys, deletes the parameters, and a second run does nothing", { skip: process.platform === "win32" ? "needs bash" : false }, () => {
  const { work, ndjson, run } = teardownFixture();
  try {
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(work, "out", "audit-final-i-0abc.ndjson"), "utf8"), ndjson);
    assert.ok(readFileSync(join(work, "data", "audit-final.ndjson.gz.b64"), "utf8").length > 20000, "the fixture needs more than one piece");
    assert.match(readFileSync(join(work, "terraform.log"), "utf8"), /^destroy -input=false -auto-approve$/m);
    assert.equal(readFileSync(join(work, "params"), "utf8"), "");
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /no instance in the Terraform state/);
    assert.match(second.stderr, /no SSM parameters under \/zero\//);
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("teardown.sh stops before destroy when the copy fails, and a rerun finishes", { skip: process.platform === "win32" ? "needs bash" : false }, () => {
  const { work, ndjson, run } = teardownFixture();
  try {
    const failed = run({ FAIL_COPY: "1" });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /run teardown\.sh again/);
    assert.doesNotMatch(readFileSync(join(work, "terraform.log"), "utf8"), /destroy/);
    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(work, "out", "audit-final-i-0abc.ndjson"), "utf8"), ndjson);
    assert.match(readFileSync(join(work, "terraform.log"), "utf8"), /destroy/);
  } finally { rmSync(work, { recursive: true, force: true }); }
});
