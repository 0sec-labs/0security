#!/usr/bin/env node
/**
 * Regenerates the evidence format v1 test vectors in this folder. Ed25519 signatures are deterministic, so the output is
 * byte-for-byte reproducible. The two keys below are TEST KEYS derived from public seeds: never use them for anything real.
 *
 *   node spec/evidence-v1/generate.mjs           write the vectors
 *   node spec/evidence-v1/generate.mjs --check   fail when the files on disk differ from what would be written
 *
 * Uses only node:*. It does not import 0, on purpose: it is a third, independent implementation of the signing side.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const check = process.argv.includes("--check");
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const keyFromSeed = (text) => {
  const seed = createHash("sha256").update(text).digest();
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  return { priv, pubPem: createPublicKey(priv).export({ type: "spki", format: "pem" }), keyId: createHash("sha256").update(createPublicKey(priv).export({ type: "spki", format: "der" })).digest("hex") };
};
const key = keyFromSeed("0security evidence v1 test vector key A");
const other = keyFromSeed("0security evidence v1 test vector key B");

const sha = (b) => createHash("sha256").update(b).digest("hex");
const pae = (type, payload) => Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${payload.length} `), payload]);
const TYPE = "application/vnd.in-toto+json";
const files = {
  "findings.json": '{"findings":[{"id":"f1","severity":"high","title":"Example finding"}]}\n',
  "findings.md": "# Findings\n\n- f1: Example finding (high)\n",
  "sbom.json": '{"bomFormat":"CycloneDX","specVersion":"1.5","components":[]}\n',
};
const predicate = { signedAt: "2026-12-01T12:00:00.000Z", generatedAt: "2026-12-01T11:59:00.000Z", tool: { name: "0security", version: "0.0.0-vector" }, models: ["model-x"], scanIds: ["scan-1"], repository: { name: "example", commit: "0123456789abcdef0123456789abcdef01234567", uncommittedChanges: false }, counts: { findings: 1, sbomComponents: 0, advisories: null } };
const statement = (over = {}) => {
  const subject = Object.keys(files).sort().map((name) => ({ name, digest: { sha256: sha(files[name]) } }));
  return JSON.stringify({ _type: "https://in-toto.io/Statement/v1", subject, predicateType: "https://0.security/evidence/v1", predicate, ...over });
};
const envelope = (json, k = key) => {
  const payload = Buffer.from(json, "utf8");
  return { payloadType: TYPE, payload: payload.toString("base64"), signatures: [{ keyid: k.keyId, sig: sign(null, pae(TYPE, payload), k.priv).toString("base64") }] };
};
const dsse = (e) => `${JSON.stringify(e, null, 2)}\n`;

const cases = [];
const out = new Map(); // relative path -> content
const add = (name, description, { exit, ok, kinds, pubkey = "public-key.pem", content = files, sig }) => {
  for (const [f, c] of Object.entries(content)) out.set(`bundles/${name}/${f}`, c);
  if (sig !== undefined) out.set(`bundles/${name}/evidence.dsse.json`, sig);
  cases.push({ name, description, bundle: `bundles/${name}`, pubkey, expect: { exit, ok, problemKinds: kinds } });
};
const good = dsse(envelope(statement()));
add("valid", "Untouched bundle, signed by key A, verified with key A.", { exit: 0, ok: true, kinds: [], sig: good });
add("wrong-key", "The valid bundle checked with key B: the key id in the envelope does not match.", { exit: 1, ok: false, kinds: ["wrong-key"], pubkey: "other-public-key.pem", sig: good });
add("modified-file", "findings.json changed by one byte after signing.", { exit: 1, ok: false, kinds: ["modified"], content: { ...files, "findings.json": files["findings.json"].replace("high", "low ") }, sig: good });
const { "findings.md": _dropped, ...withoutMd } = files;
add("missing-file", "A signed file (findings.md) was deleted.", { exit: 1, ok: false, kinds: ["missing"], content: withoutMd, sig: good });
add("added-file", "An unsigned file was added to the folder.", { exit: 1, ok: false, kinds: ["added"], content: { ...files, "extra.txt": "not signed\n" }, sig: good });
add("no-signature", "evidence.dsse.json is absent.", { exit: 1, ok: false, kinds: ["no-signature"] });
const flipped = envelope(statement()); const raw = Buffer.from(flipped.signatures[0].sig, "base64"); raw[0] ^= 1; flipped.signatures[0].sig = raw.toString("base64");
add("bad-signature", "One bit of the signature flipped.", { exit: 1, ok: false, kinds: ["bad-signature"], sig: dsse(flipped) });
const retyped = envelope(statement()); retyped.payload = Buffer.from(statement({ predicate: { ...predicate, signedAt: "2030-01-01T00:00:00.000Z" } })).toString("base64");
add("tampered-payload", "The signed statement was edited (signedAt moved) without re-signing.", { exit: 1, ok: false, kinds: ["bad-signature"], sig: dsse(retyped) });
add("malformed-envelope", "evidence.dsse.json is valid JSON but not a DSSE envelope.", { exit: 1, ok: false, kinds: ["malformed"], sig: "{}\n" });
add("unsafe-subject-name", "Correctly signed, but a subject name is a path (../escape). Verifiers must reject it, not read it.", { exit: 1, ok: false, kinds: ["malformed"], sig: dsse(envelope(statement({ subject: [{ name: "../escape", digest: { sha256: sha("x") } }] }))) });
add("unsupported-version", "Correctly signed, but the predicate type is https://0.security/evidence/v2. Inconclusive, not tampering.", { exit: 2, ok: false, kinds: ["unsupported-version"], sig: dsse(envelope(statement({ predicateType: "https://0.security/evidence/v2" }))) });

out.set("public-key.pem", key.pubPem);
out.set("other-public-key.pem", other.pubPem);
out.set("vectors.json", `${JSON.stringify({ spec: "https://0.security/evidence/v1", note: "Test keys only. exit is the exit code of a conforming verifier run as: verify <bundle> --pub <pubkey>.", keyIds: { "public-key.pem": key.keyId, "other-public-key.pem": other.keyId }, cases }, null, 2)}\n`);

if (check) {
  let bad = 0;
  for (const [rel, content] of out) {
    const p = join(root, rel);
    if (!existsSync(p) || readFileSync(p, "utf8") !== content) { console.error(`differs: ${rel}`); bad++; }
  }
  const walk = (d, pre = "") => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name), `${pre}${e.name}/`) : [`${pre}${e.name}`]);
  for (const rel of walk(root)) if (rel !== "generate.mjs" && !out.has(rel)) { console.error(`unexpected: ${rel}`); bad++; }
  process.exit(bad ? 1 : 0);
}
rmSync(join(root, "bundles"), { recursive: true, force: true });
for (const [rel, content] of out) { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, content); }
console.log(`wrote ${out.size} files`);
