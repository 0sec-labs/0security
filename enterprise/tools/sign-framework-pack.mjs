#!/usr/bin/env node
// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Sign a framework pack (regulatory red-team presets) offline with a license signing key. The private key is read from the
// file path only, never from the environment, never printed and never copied. The CLI loads the signed file from
// ZERO_FRAMEWORK_PACKS when the license grants framework-packs (enterprise/src/framework-packs.ts verifies it).
//
//   node enterprise/tools/sign-framework-pack.mjs <body.json> --key <private-key-file> [--kid k2] -o <out.0pack.json>
//   body.json: { "id": "regulatory-ch-eu", "version": "2026.12.1", "issued": "2026-12-09", "frameworks": [ <Framework>, ... ] }
//
// Check a signed pack against a public key (base64 SPKI DER, as in PRODUCTION_PUBLIC_KEYS):
//   node enterprise/tools/sign-framework-pack.mjs --verify <pack.0pack.json> --pub <public-key-b64-file>
import { createPublicKey, sign, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { ToolError, readPrivateKey } from "./license-lib.mjs";

export const FRAMEWORK_PACK_TYPE = "0security.framework-pack";
const PACK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KID = /^[A-Za-z0-9._-]{1,32}$/;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

function readText(file, what) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new ToolError(`could not read ${what}`);
  }
}

/** Light checks only; the verifier in enterprise/src/framework-packs.ts is the authority and runs on load. */
function checkBody(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ToolError("the body must be a JSON object");
  if (typeof body.id !== "string" || !PACK_ID.test(body.id)) throw new ToolError("the body needs an id (lower case letters, digits, . _ -)");
  if (typeof body.version !== "string" || !body.version.trim()) throw new ToolError("the body needs a version");
  if (typeof body.issued !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(body.issued)) throw new ToolError("the body needs an issued date like 2026-12-09");
  if (!Array.isArray(body.frameworks) || body.frameworks.length === 0) throw new ToolError("the body needs a non-empty frameworks list");
  for (const f of body.frameworks) {
    if (typeof f?.id !== "string" || !Array.isArray(f?.controls) || f.controls.length === 0) throw new ToolError("every framework needs an id and controls");
  }
}

try {
  const { values, positionals } = parseArgs({
    options: {
      key: { type: "string" },
      kid: { type: "string" },
      out: { type: "string", short: "o" },
      force: { type: "boolean" },
      verify: { type: "string" },
      pub: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.verify) {
    if (!values.pub) throw new ToolError("--pub <public-key-b64-file> is required with --verify");
    let pack;
    try {
      pack = JSON.parse(readText(values.verify, "--verify file"));
    } catch (e) {
      throw e instanceof ToolError ? e : new ToolError("the pack is not JSON");
    }
    if (pack?.type !== FRAMEWORK_PACK_TYPE || pack.v !== 1) throw new ToolError("the file is not a v1 framework pack");
    const payload = Buffer.from(String(pack.payload), "base64");
    const pubText = readText(values.pub, "--pub file").trim();
    let good = false;
    try {
      const key = createPublicKey({ key: Buffer.from(pubText, "base64"), format: "der", type: "spki" });
      good = verify(null, payload, key, Buffer.from(String(pack.sig), "base64"));
    } catch {
      good = false;
    }
    if (!good) throw new ToolError("the pack is not signed by that key");
    const body = JSON.parse(payload.toString("utf8"));
    console.log(`ok: ${body.id} ${body.version}, kid ${pack.keyid}, ${body.frameworks.length} frameworks (${body.frameworks.map((f) => f.id).join(", ")})`);
  } else {
    if (positionals.length !== 1) throw new ToolError("give exactly one body file: sign-framework-pack.mjs <body.json> --key <file> -o <out.0pack.json>");
    if (!values.out) throw new ToolError("-o <out.0pack.json> is required");
    if (existsSync(values.out) && !values.force) throw new ToolError(`${values.out} exists; pass --force to replace it`);
    const kid = values.kid ?? "k2";
    if (!KID.test(kid)) throw new ToolError("--kid must be a short key id such as k2");
    const raw = readText(positionals[0], "the body file");
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ToolError("the body file is not JSON");
    }
    checkBody(body);
    const key = readPrivateKey(values.key);
    // The payload is the canonical JSON of the body (no whitespace), signed as is.
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const envelope = { type: FRAMEWORK_PACK_TYPE, v: 1, payload: payload.toString("base64"), keyid: kid, sig: sign(null, payload, key).toString("base64") };
    writeFileSync(values.out, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o644 });
    console.error(`signed ${body.id} ${body.version} (${body.frameworks.length} frameworks) with ${kid} -> ${values.out}`);
  }
} catch (e) {
  if (e instanceof ToolError) fail(e.message);
  throw e;
}
