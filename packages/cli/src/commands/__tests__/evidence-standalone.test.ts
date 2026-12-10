import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { signEvidence as signEvidenceStatement } from "../../enterprise-bridge.js";
import type { Finding } from "@0/engine/shared";
import { EVIDENCE_SIGNATURE_FILE, verifyEvidenceFolder } from "../evidence-signature.js";
import { buildEvidence, type EvidenceDeps, type EvidenceInput } from "../findings-evidence.js";

// Conformance: scripts/verify-evidence.mjs has no imports from this repo, so it must be held to the same answers as
// the verifier inside the CLI. All keys are generated in memory and written to a throwaway folder.
const standalone = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../scripts/verify-evidence.mjs");
const vectorDir = resolve(dirname(standalone), "../spec/evidence-v1");
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "0-evstandalone-")); dirs.push(dir); return dir; };

const finding = { id: "a", templateId: "t", title: "Finding a", description: "d", severity: "high", category: "injection", status: "confirmed", evidence: { request: "", response: "" }, fingerprint: "fp-a", timestamp: Date.UTC(2026, 8, 1), reviewAnnotation: { path: "src/a.ts", startLine: 3 } } as unknown as Finding;
const input: EvidenceInput = { findings: [{ finding, scanId: "scan-1", scanTarget: "/srv/app", scanStartedAt: "2026-09-01T00:00:00.000Z", scanModel: "model-x" }], unreadable: [] };
const deps: EvidenceDeps = { err: () => undefined, load: () => input, git: (_r, args) => (args[0] === "rev-parse" ? "abc123def456\n" : args[0] === "status" ? "" : undefined), now: () => new Date("2026-11-21T00:00:00Z"), version: () => "9.9.9", signing: { refusal: () => null, sign: (json, pem) => signEvidenceStatement(json, pem) } };

async function signedFolder() {
  const base = tmp();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyPath = join(base, "key.pem"); writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  const pubPath = join(base, "pub.pem"); writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }) as string);
  const repo = join(base, "repo"); mkdirSync(repo);
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version: "4.17.20" } } }));
  const folder = join(base, "evidence");
  await buildEvidence(folder, { repo, sign: keyPath }, deps);
  return { base, folder, pubPath, pem: publicKey.export({ type: "spki", format: "pem" }) as string };
}

/** Runs the standalone script the way a user without 0 would, and returns its JSON result and exit code. */
function runStandalone(folder: string, pubPath: string) {
  try {
    const out = execFileSync(process.execPath, [standalone, folder, "--pub", pubPath, "--json"], { encoding: "utf8" });
    return { code: 0, result: JSON.parse(out) };
  } catch (error) {
    const e = error as { status: number; stdout: string };
    return { code: e.status, result: JSON.parse(e.stdout) };
  }
}

describe("standalone evidence verifier", () => {
  const cases: Array<[string, (s: Awaited<ReturnType<typeof signedFolder>>) => void | Promise<void>, boolean]> = [
    ["a folder that was not touched", () => undefined, true],
    ["a signed file that was edited", s => appendFileSync(join(s.folder, "findings.json"), " "), false],
    ["a signed file that was deleted", s => unlinkSync(join(s.folder, "findings.md")), false],
    ["a file that was added after signing", s => writeFileSync(join(s.folder, "extra.txt"), "x"), false],
    ["the signature file removed", s => unlinkSync(join(s.folder, EVIDENCE_SIGNATURE_FILE)), false],
    ["a damaged signature file", s => writeFileSync(join(s.folder, EVIDENCE_SIGNATURE_FILE), "{}"), false],
  ];
  for (const [name, tamper, ok] of cases) {
    it(`gives the same answer as 0 evidence verify for ${name}`, async () => {
      const s = await signedFolder();
      await tamper(s);
      const inCli = verifyEvidenceFolder(s.folder, s.pem);
      const alone = runStandalone(s.folder, s.pubPath);
      expect(alone.result).toEqual(inCli);
      expect(alone.result.ok).toBe(ok);
      expect(alone.code).toBe(ok ? 0 : 1);
    });
  }

  it("gives the same answer for a different key", async () => {
    const s = await signedFolder();
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) as string;
    const otherPath = join(s.base, "other.pem"); writeFileSync(otherPath, other);
    const alone = runStandalone(s.folder, otherPath);
    expect(alone.result).toEqual(verifyEvidenceFolder(s.folder, other));
    expect(alone.result.problems[0].kind).toBe("wrong-key");
    expect(alone.code).toBe(1);
  });

  it("refuses a private key and a missing --pub with exit 2", async () => {
    const s = await signedFolder();
    const keyPath = join(s.base, "key.pem");
    const run = (...args: string[]) => { try { execFileSync(process.execPath, [standalone, ...args], { encoding: "utf8", stdio: "pipe" }); return 0; } catch (error) { return (error as { status: number }).status; } };
    expect(run(s.folder, "--pub", keyPath)).toBe(2);
    expect(run(s.folder)).toBe(2);
  });
});

// The published test vectors (spec/evidence-v1, described in docs evidence-format.md): both verifiers must give the
// documented exit code and problem kinds, and the same full result as each other, for every vector.
interface Vector { name: string; bundle: string; pubkey: string; expect: { exit: number; ok: boolean; problemKinds: string[] } }
const vectors = JSON.parse(readFileSync(join(vectorDir, "vectors.json"), "utf8")).cases as Vector[];

describe("evidence format v1 test vectors", () => {
  it("lists the vectors the spec names", () => {
    expect(vectors.map(v => v.name)).toEqual(expect.arrayContaining(["valid", "wrong-key", "modified-file", "missing-file", "added-file", "no-signature", "bad-signature", "tampered-payload", "malformed-envelope", "unsafe-subject-name", "unsupported-version"]));
  });
  for (const v of vectors) {
    it(`${v.name}: both verifiers give exit ${v.expect.exit}`, () => {
      const folder = join(vectorDir, v.bundle); const pubPath = join(vectorDir, v.pubkey);
      const alone = runStandalone(folder, pubPath);
      expect(alone.code).toBe(v.expect.exit);
      expect(alone.result.ok).toBe(v.expect.ok);
      expect(alone.result.problems.map((p: { kind: string }) => p.kind)).toEqual(v.expect.problemKinds);
      expect(alone.result).toEqual(verifyEvidenceFolder(folder, readFileSync(pubPath, "utf8")));
    });
  }
  it("is reproducible: the generator output matches the committed files", () => {
    expect(() => execFileSync(process.execPath, [join(vectorDir, "generate.mjs"), "--check"], { stdio: "pipe" })).not.toThrow();
  });
});
