#!/usr/bin/env node
// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Create an Ed25519 license signing keypair.
//   node enterprise/tools/generate-keypair.mjs <private-key-file>
// Writes the private key (PKCS8 PEM, mode 0600) to <private-key-file> and the public key to
// <private-key-file>.pub.b64 (base64 of the SPKI DER, the format of PRODUCTION_PUBLIC_KEYS).
// The private key is never printed. Keep it out of the repository; store it in a secret manager.
import { generateKeyPairSync } from "node:crypto";
import { closeSync, constants, existsSync, writeFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";

import { ToolError, assertOutsideRepo, openGuarded } from "./license-lib.mjs";

const target = process.argv[2];
if (!target) {
  console.error("usage: node enterprise/tools/generate-keypair.mjs <private-key-file>");
  process.exit(2);
}
const privatePath = resolve(target);
const publicPath = `${privatePath}.pub.b64`;
try {
  assertOutsideRepo(privatePath, "the private key file");
} catch (e) {
  console.error(e instanceof ToolError ? `error: ${e.message}` : "error: could not check the key path");
  process.exit(2);
}
if (existsSync(privatePath) || existsSync(publicPath)) {
  console.error("refusing to overwrite an existing key file");
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
let fd;
try {
  fd = openGuarded(privatePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600, "the private key file");
} catch (e) {
  console.error(e instanceof ToolError ? `error: ${e.message}` : "error: could not create the private key file");
  process.exit(2);
}
writeSync(fd, privateKey.export({ type: "pkcs8", format: "pem" }));
closeSync(fd);
const publicB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
writeFileSync(publicPath, `${publicB64}\n`, { mode: 0o644, flag: "wx" });
console.log(`private key written to ${privatePath} (mode 0600, not shown)`);
console.log(`public key (safe to commit): ${publicB64}`);
