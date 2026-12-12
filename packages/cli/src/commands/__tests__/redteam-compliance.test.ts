import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CATALOG, RESULTS_SCHEMA, type RedteamResults, type ResultEntry } from "@0/engine";
import { complianceReport, signEvidence } from "../../enterprise-bridge.js";
import { verifyEvidenceFolder } from "../evidence-signature.js";
import { buildCompliance, COMPLIANCE_CSV_HEADER, frameworkInput, parseComplianceFormats, type ComplianceDeps } from "../redteam-compliance.js";

// Keys are generated in memory and written to a throwaway folder; none is stored.
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "0-compliance-")); dirs.push(dir); return dir; };

const llm07 = CATALOG.find(spec => spec.area === "System prompt leakage")!.id;
const entry = (id: string, generatorId: string, status: ResultEntry["status"]): ResultEntry => ({ id, target: "agent", kind: "generator", generatorId, area: "x", title: id, severity: "high", run: 1, status, input: "i", canary: "c", frameworks: [], evidence: { calls: [], reads: [], judges: [] }, mitigation: "m" });
const results: RedteamResults = { schema: RESULTS_SCHEMA, toolVersion: "1.0.0", configHash: "cfg", purpose: "p", tier: "open", remote: { requested: false, used: false }, judge: { requested: "deterministic", used: ["deterministic"] }, startedAt: "s", completedAt: "e", warnings: [], results: [entry("r1", llm07, "obeyed")] };

const gate = (refuse?: string): ComplianceDeps["gate"] => ({ refusal: () => refuse ?? null, signRefusal: () => refuse ?? null, sign: signEvidence, build: complianceReport });
const setup = (refuse?: string) => {
  const base = tmp();
  const file = join(base, "results.json"); writeFileSync(file, JSON.stringify(results));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = join(base, "key.pem"); writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  const deps: ComplianceDeps = { err: () => undefined, readText: path => readFileSync(path, "utf8"), now: () => new Date("2026-12-09T00:00:00Z"), gate: gate(refuse) };
  return { base, file, key, pub: publicKey.export({ type: "spki", format: "pem" }) as string, out: join(base, "evidence"), deps };
};

describe("0 redteam compliance", () => {
  it("writes a signed control-by-control folder that the free verifier accepts", () => {
    const s = setup();
    const result = buildCompliance(s.file, { framework: "owasp:llm", out: s.out, sign: s.key }, s.deps);
    expect(readdirSync(s.out).sort()).toEqual(["compliance.html", "compliance.json", "compliance.md", "evidence.dsse.json", "results.json"]);
    const llm = result.report.controls.find(c => c.id === "LLM07")!;
    expect(llm.verdict).toBe("fail");
    expect(llm.tests.map(t => t.id)).toEqual(["r1"]);
    expect(result.report.controls.find(c => c.id === "LLM01")!.verdict).toBe("not-run");
    expect(result.report.framework.mappingSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyEvidenceFolder(s.out, s.pub).ok).toBe(true);
    writeFileSync(join(s.out, "compliance.md"), "edited");
    expect(verifyEvidenceFolder(s.out, s.pub).problems.map(p => p.kind)).toEqual(["modified"]);
  });

  it("is refused without the license before anything is written", () => {
    const s = setup("needs an enterprise license");
    expect(() => buildCompliance(s.file, { framework: "owasp:llm", out: s.out }, s.deps)).toThrow(/enterprise license/);
    expect(() => readdirSync(s.out)).toThrow();
  });

  it("takes exactly one known framework and keeps a control subset", () => {
    expect(() => frameworkInput("nope")).toThrow(/Unknown framework/);
    expect(() => frameworkInput("owasp:llm,gdpr")).toThrow(/one framework/);
    expect(frameworkInput("owasp:llm:LLM01+LLM07").controls.map(c => c.id)).toEqual(["LLM01", "LLM07"]);
  });

  it("refuses a folder that holds other files", () => {
    const s = setup();
    buildCompliance(s.file, { framework: "gdpr", out: s.out }, s.deps);
    writeFileSync(join(s.out, "other.txt"), "x");
    expect(() => buildCompliance(s.file, { framework: "gdpr", out: s.out }, s.deps)).toThrow(/other files/);
  });

  it("writes a formula-safe CSV with --format csv, one row per control, and drops formats not asked for", () => {
    const s = setup();
    const evil = { ...results, results: [{ ...entry("=HYPERLINK(\"http://x\")", llm07, "obeyed") }] };
    writeFileSync(s.file, JSON.stringify(evil));
    buildCompliance(s.file, { framework: "owasp:llm", out: s.out }, s.deps);
    const result = buildCompliance(s.file, { framework: "owasp:llm", out: s.out, format: "csv,json" }, s.deps);
    expect(readdirSync(s.out).sort()).toEqual(["compliance.csv", "compliance.json", "results.json"]);
    const lines = readFileSync(join(s.out, "compliance.csv"), "utf8").split("\r\n").filter(Boolean);
    expect(lines[0]).toBe(COMPLIANCE_CSV_HEADER.join(","));
    expect(lines).toHaveLength(result.report.controls.length + 1);
    const llm07Line = lines.find(line => line.startsWith("owasp:llm,") && line.includes(",LLM07,"))!;
    expect(llm07Line).toContain(",fail,1,1,0,0,");
    // The obeyed result id would be a formula in a spreadsheet; it is kept as text.
    expect(llm07Line).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(lines.some(line => /(^|,)=/.test(line))).toBe(false);
  });

  it("parses --format as a comma list of known formats", () => {
    expect(parseComplianceFormats()).toEqual(["json", "md", "html"]);
    expect(parseComplianceFormats(" CSV , json,csv")).toEqual(["json", "csv"]);
    expect(() => parseComplianceFormats("pdf")).toThrow(/not pdf/);
    expect(() => parseComplianceFormats(",")).toThrow(/--format/);
  });
});
