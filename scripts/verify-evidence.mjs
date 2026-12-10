#!/usr/bin/env node
/**
 * Standalone verifier for a 0security signed evidence folder. It needs Node 18 or newer and nothing else:
 * no install of 0, no license, no network, no dependency outside node:*.
 *
 *   node verify-evidence.mjs <folder> --pub <public-key.pem> [--json]
 *
 * Exit 0 when the signature and every file match, 1 when something does not, 2 when the check cannot be completed
 * (usage error, or a signed format version this verifier does not know).
 * The format is described in docs/src/content/docs/evidence-format.md. This file must give the same answer as
 * `0 evidence verify`; packages/cli/src/commands/__tests__/evidence-standalone.test.ts checks that.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const SIGNATURE_FILE = "evidence.dsse.json";
const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PREDICATE_TYPE = "https://0.security/evidence/v1";
const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const pae = (type, payload) => {
  const t = Buffer.from(type, "utf8");
  return Buffer.concat([Buffer.from(`DSSEv1 ${t.length} `, "utf8"), t, Buffer.from(` ${payload.length} `, "utf8"), payload]);
};
const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

/** Same result shape as `0 evidence verify --json`. Never throws for bad input. */
export function verifyEvidenceFolder(folder, publicKeyPem) {
  const dir = resolve(folder);
  const result = { ok: false, keyId: null, signedAt: null, commit: null, filesChecked: 0, problems: [] };
  const fail = (kind, message, file) => { result.problems.push({ kind, message, ...(file ? { file } : {}) }); return result; };

  let publicKey;
  try { publicKey = createPublicKey(publicKeyPem); } catch { return fail("malformed", "The public key file is not a public key in PEM format."); }
  if (publicKey.asymmetricKeyType !== "ed25519") return fail("malformed", "The public key is not an Ed25519 key.");
  result.keyId = sha256Hex(publicKey.export({ type: "spki", format: "der" }));

  let raw;
  try {
    if (!statSync(dir).isDirectory()) return fail("malformed", `'${folder}' is not a folder.`);
    const path = join(dir, SIGNATURE_FILE);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_ENVELOPE_BYTES) return fail("malformed", `${SIGNATURE_FILE} is not a regular file of a sensible size.`);
    raw = readFileSync(path, "utf8");
  } catch {
    return fail("no-signature", `No ${SIGNATURE_FILE} in '${folder}'. The folder was not signed, or the signature was removed.`);
  }

  let envelope, payload;
  try {
    envelope = JSON.parse(raw);
    if (envelope.payloadType !== PAYLOAD_TYPE || typeof envelope.payload !== "string" || !Array.isArray(envelope.signatures)) throw new Error("shape");
    payload = Buffer.from(envelope.payload, "base64");
  } catch { return fail("malformed", `${SIGNATURE_FILE} is not a DSSE envelope for an in-toto statement.`); }

  const signatures = envelope.signatures.filter((s) => s && typeof s.sig === "string");
  if (!signatures.length) return fail("malformed", `${SIGNATURE_FILE} holds no signature.`);
  const candidates = signatures.filter((s) => s.keyid === undefined || s.keyid === "" || s.keyid === result.keyId);
  if (!candidates.length) return fail("wrong-key", `The folder was signed with a different key (key id ${String(signatures[0].keyid).slice(0, 16)}...). This public key has id ${result.keyId.slice(0, 16)}....`);
  const message = pae(PAYLOAD_TYPE, payload);
  const genuine = candidates.some((s) => { try { return verify(null, message, publicKey, Buffer.from(String(s.sig), "base64")); } catch { return false; } });
  if (!genuine) return fail("bad-signature", "The signature does not match the signed statement. The envelope was changed or signed with another key.");

  let statement;
  try {
    statement = JSON.parse(payload.toString("utf8"));
    if (statement._type !== STATEMENT_TYPE || typeof statement.predicateType !== "string" || !Array.isArray(statement.subject)) throw new Error("shape");
    if (statement.predicateType !== PREDICATE_TYPE && !/^https:\/\/0\.security\/evidence\/v[0-9]+$/.test(statement.predicateType)) throw new Error("shape");
  } catch { return fail("malformed", "The signed statement is not a 0security evidence statement."); }
  // A genuine signature over a format version this verifier does not know: inconclusive, not tampering.
  if (statement.predicateType !== PREDICATE_TYPE) return fail("unsupported-version", `The folder is signed, but its format (${String(statement.predicateType)}) is newer than this verifier understands (${PREDICATE_TYPE}). Use a newer verifier.`);
  result.signedAt = typeof statement.predicate?.signedAt === "string" ? statement.predicate.signedAt : null;
  result.commit = typeof statement.predicate?.repository?.commit === "string" ? statement.predicate.repository.commit : null;

  const signed = new Map();
  for (const entry of statement.subject) {
    const name = entry?.name; const digest = entry?.digest?.sha256;
    if (typeof name !== "string" || !SAFE_NAME.test(name) || name === SIGNATURE_FILE || typeof digest !== "string") return fail("malformed", "The signed statement lists a file name or digest that is not valid.");
    signed.set(name, digest);
  }

  for (const [name, digest] of signed) {
    const path = join(dir, name);
    let info;
    try { info = lstatSync(path); } catch { fail("missing", `${name} was signed but is not in the folder.`, name); continue; }
    if (!info.isFile()) { fail("modified", `${name} is not a regular file.`, name); continue; }
    result.filesChecked += 1;
    if (sha256Hex(readFileSync(path)) !== digest) fail("modified", `${name} was changed after it was signed.`, name);
  }
  for (const name of readdirSync(dir).sort()) {
    if (name === SIGNATURE_FILE || signed.has(name)) continue;
    fail("added", `${name} is in the folder but was not signed.`, name);
  }
  result.ok = result.problems.length === 0;
  return result;
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes("--json");
  const pubAt = args.indexOf("--pub");
  const pubPath = pubAt >= 0 ? args[pubAt + 1] : undefined;
  const positional = args.filter((a, i) => a !== "--json" && a !== "--pub" && i !== pubAt + 1);
  if (positional.length !== 1 || !pubPath) {
    process.stderr.write("Usage: node verify-evidence.mjs <folder> --pub <public-key.pem> [--json]\n");
    return 2;
  }
  let pem;
  try {
    if (statSync(pubPath).size > 16 * 1024) throw new Error("size");
    pem = readFileSync(pubPath, "utf8");
  } catch { process.stderr.write(`--pub '${pubPath}' cannot be read as a public key file.\n`); return 2; }
  if (/PRIVATE KEY/.test(pem)) { process.stderr.write("--pub must be the public key. That file holds a private key: do not share it.\n"); return 2; }

  const result = verifyEvidenceFolder(positional[0], pem);
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (result.ok) {
    process.stdout.write(`Signature valid. ${result.filesChecked} files match what was signed${result.signedAt ? ` on ${result.signedAt}` : ""}.\n`);
    process.stdout.write(`Key id: ${result.keyId}\n`);
    if (result.commit) process.stdout.write(`Repository commit: ${result.commit}\n`);
    process.stdout.write("This shows the files are unchanged since the holder of this key signed them. It does not show the findings are right.\n");
  } else {
    process.stdout.write(`Verification FAILED for '${positional[0]}'.\n`);
    for (const problem of result.problems) process.stdout.write(`- ${problem.message}\n`);
  }
  return result.ok ? 0 : result.problems.some((p) => p.kind === "unsupported-version") ? 2 : 1;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv);
