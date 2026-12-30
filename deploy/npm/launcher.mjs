#!/usr/bin/env node
// Starts 0security on Node.js. npm installs this file as the `0security` and `0` commands.
//
// The program is the bundle in ../dist (scripts/bundle-cli.mjs). This file only checks the Node.js version, tells the
// program how it was installed and where foxguard is, then loads it in this same process. foxguard, the static
// analysis engine `0security scan` runs first, ships in an optional dependency per platform
// (`@0security/foxguard-<platform>`); npm installs only the one that matches this machine. Nothing here makes a
// network call or runs an install script.
import { chmodSync } from "node:fs";
import { createRequire } from "node:module";

const FOXGUARD = {
  "linux-x64": "@0security/foxguard-linux-x64",
  "linux-arm64": "@0security/foxguard-linux-arm64",
  "darwin-arm64": "@0security/foxguard-darwin-arm64",
  "win32-x64": "@0security/foxguard-win32-x64",
};

const major = Number(process.versions.node.split(".")[0]);
if (!(major >= 24)) {
  process.stderr.write(`0security: needs Node.js 24 or newer, and this is Node.js ${process.versions.node}. Install Node.js 24 (https://nodejs.org/) or run the container image: docker run ghcr.io/0sec-labs/0security\n`);
  process.exit(1);
}

// The install script's wrapper says "script" (it updates by running the install script again), the offline bundle's
// wrapper says "bundle" (it updates with a newer bundle), and the GitHub Action's install says "action". Otherwise this
// is npm, or npx when npm runs the package from its ephemeral _npx cache.
if (!["script", "bundle", "action"].includes(process.env.ZERO_INSTALL_METHOD ?? "")) {
  process.env.ZERO_INSTALL_METHOD = /[\\/]_npx[\\/]/.test(import.meta.url) ? "npx" : "npm";
}

// Point the program at the packaged foxguard, unless the user already set ZERO_FOXGUARD_PATH. A machine without a
// foxguard package (another platform, or --omit=optional) still runs; `0security scan` then says how to add one.
if (!process.env.ZERO_FOXGUARD_PATH) {
  const name = FOXGUARD[`${process.platform}-${process.arch}`];
  if (name) {
    try {
      const path = createRequire(import.meta.url).resolve(`${name}/bin/${process.platform === "win32" ? "foxguard.exe" : "foxguard"}`);
      // A package manager can drop the executable bit when it unpacks a tarball; restore it.
      if (process.platform !== "win32") {
        try { chmodSync(path, 0o755); } catch { /* read-only install: it may already be executable */ }
      }
      process.env.ZERO_FOXGUARD_PATH = path;
    } catch { /* not installed */ }
  }
}

await import("../dist/0.js");
