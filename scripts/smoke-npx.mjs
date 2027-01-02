#!/usr/bin/env node
// Smoke: `npx 0security` works on the packed package, as a user runs it. release.yml's build job runs this on
// dist-release/0security.tgz, the exact file npm-publish publishes.
//
//   node scripts/smoke-npx.mjs <0security.tgz> <npm-out> <version>
//
// In a fresh folder with its own npm cache and HOME, and no provider key:
//  1. `npx --yes ./0security.tgz --version` prints the version (npx must pick the `0security` bin);
//  2. `npx --yes ./0security.tgz --help` prints the command list;
//  3. with this machine's foxguard package next to it (`npx --package ./0security.tgz --package ./<foxguard>.tgz
//     0security scan <folder>`), a scan of a one-file fixture reports the foxguard lead from that package, then exits 2
//     because no model is connected.
// The tarball is copied in and named `./0security.tgz`: npx runs an absolute path as a command, not as a package.
// Before the foxguard packages are on the registry, step 1 and 2 skip the optional dependency they cannot fetch.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { PLATFORMS } from "./npm-pack.mjs";

const [tarball, npmOut, version] = process.argv.slice(2);
if (!tarball || !npmOut || !version) {
  console.error("usage: smoke-npx.mjs <0security.tgz> <npm-out> <version>");
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "0-npx-"));
const fail = (message, run) => {
  console.error(`npx smoke failed: ${message}${run ? `\n--- exit ${run.status}\n${`${run.stdout ?? ""}${run.stderr ?? ""}`.slice(0, 3000)}` : ""}`);
  rmSync(root, { recursive: true, force: true });
  process.exit(1);
};

try {
  const work = join(root, "work"), home = join(root, "home");
  mkdirSync(work); mkdirSync(home);
  copyFileSync(resolve(tarball), join(work, "0security.tgz"));
  // Only PATH from the caller, minus an installed 0security, so the foxguard found is the packaged one.
  const path = (process.env.PATH ?? "").split(delimiter).filter((dir) => !dir.endsWith(`${sep}.0${sep}bin`)).join(delimiter);
  const env = { PATH: path, HOME: home, USERPROFILE: home, npm_config_cache: join(root, "npm-cache"), npm_config_update_notifier: "false", DO_NOT_TRACK: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const npx = (args) => spawnSync("npx", ["--yes", ...args], { cwd: work, env, encoding: "utf8", timeout: 300_000, shell: process.platform === "win32" });

  const v = npx(["./0security.tgz", "--version"]);
  if (v.status !== 0 || v.stdout.trim() !== version) fail(`npx --yes ./0security.tgz --version should print ${version}`, v);
  console.log(`npx --yes ./0security.tgz --version: ${v.stdout.trim()}`);

  const help = npx(["./0security.tgz", "--help"]);
  if (help.status !== 0 || !/AI security agents for code, dependencies/.test(help.stdout) || !/\bscan\b/.test(help.stdout)) fail("npx --yes ./0security.tgz --help did not print the command list", help);
  console.log(`npx --yes ./0security.tgz --help: ${help.stdout.split("\n")[0]}`);

  const host = PLATFORMS.find((item) => item.os === process.platform && item.cpu === process.arch);
  if (!host) {
    console.log(`npx smoke ok (no foxguard package for ${process.platform}-${process.arch}; scan step skipped)`);
  } else {
    const packed = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: resolve(npmOut, `foxguard-${host.id}`), env, encoding: "utf8", shell: process.platform === "win32" });
    if (packed.status !== 0) fail(`npm pack of ${npmOut}/foxguard-${host.id} failed`, packed);
    const foxguard = readdirSync(work).find((name) => name.startsWith(`0security-foxguard-${host.id}-`) && name.endsWith(".tgz"));
    if (!foxguard) fail(`no foxguard-${host.id} tarball after npm pack`);
    const app = join(work, "app");
    mkdirSync(app);
    writeFileSync(join(app, "app.py"), "import subprocess, sys\n\ndef run(cmd):\n    return subprocess.call(cmd, shell=True)\n\nrun(sys.argv[1])\n");
    const scan = npx(["--package=./0security.tgz", `--package=./${foxguard}`, "0security", "scan", "./app", "--budget", "0.01", "--timeout", "60"]);
    const text = `${scan.stdout}${scan.stderr}`;
    if (scan.status !== 2) fail("the scan should exit 2 (pre-pass leads, no model connected)", scan);
    if (!/Reported by foxguard \d+\.\d+\.\d+/.test(text)) fail(`the scan did not report a lead from the packaged foxguard (${foxguard})`, scan);
    if (!/no model is connected/i.test(text)) fail("the scan did not say that no model is connected", scan);
    console.log(`npx --package ./0security.tgz --package ./${foxguard} 0security scan ./app: ${text.match(/Reported by foxguard \d+\.\d+\.\d+/)[0]}, exit 2 (no model)`);
    console.log("npx smoke ok");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
