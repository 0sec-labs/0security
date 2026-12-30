// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FRAMEWORK_PACK_TYPE, FrameworkPackError, MAX_FRAMEWORK_PACK_BYTES, readFrameworkPackFile, verifyFrameworkPack } from "./framework-packs.js";

const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pubB64 = (p: typeof pair) => (p.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");
const KEYS = { t1: pubB64(pair) };

const framework = (id = "finma:ai") => ({
  id, name: "FINMA Guidance 08/2024", version: "2024-12-18",
  source: { url: "https://www.finma.ch/en/documentation/finma-guidance/", retrieved: "2026-12-09" },
  verification: "verified-primary",
  controls: [
    { id: "2.4", title: "Tests and ongoing monitoring", areas: ["Direct injection"], rationale: "Adversarial testing is named in the guidance." },
    { id: "2.2", title: "Inventory and risk classification", note: "Gap: a governance duty." },
  ],
});
const body = (extra: Record<string, unknown> = {}) => ({ id: "regulatory-ch-eu", version: "2026.12.1", issued: "2026-12-09", frameworks: [framework()], ...extra });
const seal = (content: unknown, key = pair.privateKey, keyid = "t1") => {
  const payload = Buffer.from(JSON.stringify(content), "utf8");
  return JSON.stringify({ type: FRAMEWORK_PACK_TYPE, v: 1, payload: payload.toString("base64"), keyid, sig: sign(null, payload, key).toString("base64") });
};
const fails = (text: string, pattern: RegExp, reservedIds: string[] = []) => {
  expect(() => verifyFrameworkPack(text, { keys: KEYS, reservedIds })).toThrow(FrameworkPackError);
  expect(() => verifyFrameworkPack(text, { keys: KEYS, reservedIds })).toThrow(pattern);
};

describe("verifyFrameworkPack", () => {
  it("accepts a signed pack and returns its frameworks", () => {
    const pack = verifyFrameworkPack(seal(body()), { keys: KEYS, reservedIds: ["owasp:llm"] });
    expect(pack).toMatchObject({ id: "regulatory-ch-eu", version: "2026.12.1", keyid: "t1" });
    expect(pack.frameworks.map(f => f.id)).toEqual(["finma:ai"]);
    expect(pack.frameworks[0]!.controls[0]).toEqual({ id: "2.4", title: "Tests and ongoing monitoring", areas: ["Direct injection"], rationale: "Adversarial testing is named in the guidance." });
  });

  it("refuses a changed payload, a foreign key and an unknown key id", () => {
    const good = JSON.parse(seal(body())) as Record<string, string>;
    const tampered = { ...good, payload: Buffer.from(JSON.stringify(body({ version: "9" }))).toString("base64") };
    fails(JSON.stringify(tampered), /signature does not verify/);
    fails(seal(body(), other.privateKey), /signature does not verify/);
    fails(seal(body(), pair.privateKey, "nope"), /does not trust/);
    fails(seal(body(), pair.privateKey, "__proto__"), /does not trust/);
  });

  it("refuses files that are not packs", () => {
    fails("not json", /not JSON/);
    fails(JSON.stringify({ type: "other" }), /not a framework pack/);
    fails(JSON.stringify({ ...JSON.parse(seal(body())), v: 2 }), /version 2/);
    fails("x".repeat(MAX_FRAMEWORK_PACK_BYTES + 1), /larger than/);
  });

  it("validates the framework shape", () => {
    fails(seal(body({ frameworks: [] })), /1 to 50 frameworks/);
    fails(seal(body({ frameworks: [{ ...framework(), id: "Bad Id" }] })), /no valid id/);
    fails(seal(body({ frameworks: [{ ...framework(), verification: "trust-me" }] })), /verification "trust-me"/);
    fails(seal(body({ frameworks: [{ ...framework(), source: { url: "http://x.test", retrieved: "2026-12-09" } }] })), /https url/);
    fails(seal(body({ frameworks: [{ ...framework(), controls: [] }] })), /1 to 1000 controls/);
    fails(seal(body({ frameworks: [{ ...framework(), controls: [{ id: "1", title: "a" }, { id: "1", title: "b" }] }] })), /twice/);
    fails(seal(body({ frameworks: [{ ...framework(), controls: [{ id: "1", title: "a", areas: "Direct injection" }] }] })), /lists of names/);
    fails(seal(body({ id: "" })), /needs an id/);
  });

  it("refuses a pack that shadows a built-in framework or repeats an id", () => {
    fails(seal(body({ frameworks: [framework("owasp:llm")] })), /already a built-in/, ["owasp:llm"]);
    fails(seal(body({ frameworks: [framework(), framework()] })), /finma:ai twice/);
  });

  it("drops fields the format does not know", () => {
    const pack = verifyFrameworkPack(seal(body({ frameworks: [{ ...framework(), script: "run me", controls: [{ id: "1", title: "a", exec: "x" }] }] })), { keys: KEYS });
    expect(pack.frameworks[0]).not.toHaveProperty("script");
    expect(pack.frameworks[0]!.controls[0]).toEqual({ id: "1", title: "a" });
  });
});

describe("readFrameworkPackFile and the signing tool", () => {
  const tool = fileURLToPath(new URL("../tools/sign-framework-pack.mjs", import.meta.url));
  const run = (args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", timeout: 15_000 });

  it("signs a body that the verifier accepts, checks it with --verify, and names the file on errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "0ent-pack-"));
    try {
      const keyFile = join(dir, "k.pem");
      writeFileSync(keyFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      const bodyFile = join(dir, "body.json");
      writeFileSync(bodyFile, JSON.stringify(body()));
      const out = join(dir, "regulatory.0pack.json");
      const signed = run([bodyFile, "--key", keyFile, "--kid", "t1", "-o", out]);
      expect(signed.status, signed.stderr).toBe(0);
      expect(signed.stdout + signed.stderr).not.toContain("PRIVATE KEY");
      expect(readFrameworkPackFile(out, { keys: KEYS }).frameworks[0]!.id).toBe("finma:ai");

      const pubFile = join(dir, "k.pub.b64");
      writeFileSync(pubFile, KEYS.t1);
      const checked = run(["--verify", out, "--pub", pubFile]);
      expect(checked.status, checked.stderr).toBe(0);
      expect(checked.stdout).toContain("ok: regulatory-ch-eu 2026.12.1, kid t1, 1 frameworks (finma:ai)");
      expect(run([bodyFile, "--key", keyFile, "--kid", "t1", "-o", out]).stderr).toMatch(/exists; pass --force/);

      writeFileSync(out, readFileSync(out, "utf8").replace(/"sig": "[^"]+"/, `"sig": "${Buffer.from("x".repeat(64)).toString("base64")}"`));
      expect(() => readFrameworkPackFile(out, { keys: KEYS })).toThrow(new RegExp(`${out.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: the pack signature`));
      expect(() => readFrameworkPackFile(join(dir, "missing.json"), { keys: KEYS })).toThrow(/cannot read the pack file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
