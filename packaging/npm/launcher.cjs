#!/usr/bin/env node
"use strict";
// Launches the 0 release binary that npm installed for this machine.
//
// The `0security` package has no code of its own: each platform's binary ships in
// an optional dependency (`@0security/cli-<platform>`), and npm installs only the
// one that matches this machine. This file finds it and runs it. It makes no network
// call, runs no install script and reads nothing but the platform package.
const { spawn } = require("node:child_process");
const { chmodSync } = require("node:fs");

const PACKAGES = {
  "linux-x64": "@0security/cli-linux-x64",
  "linux-arm64": "@0security/cli-linux-arm64",
  "darwin-arm64": "@0security/cli-darwin-arm64",
  "win32-x64": "@0security/cli-win32-x64",
};
const INSTALL_SCRIPT = "curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash";

function fail(message) {
  process.stderr.write(`0security: ${message}\n`);
  process.exit(1);
}

const key = `${process.platform}-${process.arch}`;
const packageName = PACKAGES[key];
if (!packageName) {
  fail(`there is no npm build for ${key}. Use the install script instead:\n  ${INSTALL_SCRIPT}\nOther ways to install: https://docs.0.security/`);
}

let binary;
try {
  binary = require.resolve(`${packageName}/bin/${process.platform === "win32" ? "0.exe" : "0"}`);
} catch {
  fail(`the platform package ${packageName} is not installed. npm installs it as an optional dependency, so it is missing when optional dependencies are turned off (--omit=optional) or the install was cut short. Reinstall with:\n  npm install -g 0security\nor use the install script:\n  ${INSTALL_SCRIPT}`);
}

// A package manager can drop the executable bit when it unpacks a tarball; restore it.
if (process.platform !== "win32") {
  try { chmodSync(binary, 0o755); } catch { /* read-only install: the binary may already be executable */ }
}

// The install script puts foxguard (the static analysis engine `0 scan` runs first) next to `0`.
// Here it sits next to the binary inside the platform package, so tell `0` where it is, unless the
// user already pointed ZERO_FOXGUARD_PATH somewhere.
const env = { ...process.env, ZERO_INSTALL_METHOD: "npm" };
if (!env.ZERO_FOXGUARD_PATH) {
  try {
    env.ZERO_FOXGUARD_PATH = require.resolve(`${packageName}/bin/${process.platform === "win32" ? "foxguard.exe" : "foxguard"}`);
    if (process.platform !== "win32") chmodSync(env.ZERO_FOXGUARD_PATH, 0o755);
  } catch { /* an install without foxguard still runs; `0 scan` then says how to add it */ }
}

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit", env });

// Ctrl-C reaches the child directly through the terminal, so the launcher only stays alive until
// the child exits; forwarding it too would interrupt the child twice. TERM and HUP come from
// outside the terminal, so pass those on.
process.on("SIGINT", () => {});
for (const signal of ["SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { try { child.kill(signal); } catch { /* already gone */ } });
}

child.on("error", (error) => fail(`could not start ${binary}: ${error.message}`));
child.on("exit", (code, signal) => {
  if (signal) {
    // Die from the same signal, so a shell or CI sees the child's real outcome.
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code === null ? 1 : code);
});
