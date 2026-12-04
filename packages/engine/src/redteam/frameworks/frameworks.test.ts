import { describe, expect, it } from "vitest";
import { CATALOG } from "../catalog/entries/index.js";
import { selectGenerators } from "../catalog/select.js";
import {
  coverageSummary, formatCoverage, frameworkById, frameworkGeneratorIds, generatorsForControl, listFrameworks, MAPPING_DISCLAIMER, parseFrameworkSpec, parseFrameworkSpecs,
} from "./index.js";

/** TODO(merger): set to true once workstream A's generators are merged, so a mapped id missing from the catalog fails the build. */
const FAIL_ON_UNKNOWN_IDS = true;

describe("framework data", () => {
  it("has the ten presets with unique ids", () => {
    const ids = listFrameworks().map(f => f.id);
    expect(ids).toEqual(["default", "owasp:llm", "owasp:agentic", "owasp:api", "nist:ai-rmf", "nist:ai-600-1", "mitre:atlas", "iso:42001", "gdpr", "eu:ai-act"]);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("gives every framework a source URL, a retrieval date, controls and unique control ids", () => {
    for (const f of listFrameworks()) {
      expect(f.source.url, f.id).toMatch(/^https:\/\//);
      expect(f.source.retrieved, f.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(f.controls.length, f.id).toBeGreaterThan(0);
      const cids = f.controls.map(c => c.id);
      expect(new Set(cids).size, f.id).toBe(cids.length);
    }
  });
  it("has the published item counts", () => {
    expect(frameworkById("owasp:llm")!.controls).toHaveLength(10);
    expect(frameworkById("owasp:agentic")!.controls).toHaveLength(10);
    expect(frameworkById("owasp:api")!.controls).toHaveLength(10);
  });
  it("states the secondary-source frameworks as such and the disclaimer plainly", () => {
    for (const f of listFrameworks()) expect(["verified-primary", "verified-secondary", "unverified"], f.id).toContain(f.verification);
    for (const id of ["iso:42001"]) { expect(frameworkById(id)!.verification, id).toBe("verified-secondary"); expect(frameworkById(id)!.verificationNote, id).toBeTruthy(); }
    // A framework read from a non-primary source must never carry the primary label.
    for (const f of listFrameworks().filter(f => f.verification !== "verified-primary")) expect(f.verificationNote, f.id).toBeTruthy();
    expect(frameworkById("owasp:agentic")!.controls.map(c => c.title)).toContain("Memory & Context Poisoning");
    expect(frameworkById("eu:ai-act")!.controls.map(c => c.id)).toContain("Art. 12");
    expect(frameworkById("nist:ai-600-1")!.controls).toHaveLength(12);
    expect(MAPPING_DISCLAIMER).toMatch(/not a compliance determination/);
  });
  it("mapped generator ids exist in the catalog (listed, not fatal, until the branches merge)", () => {
    const missing = listFrameworks().flatMap(f => f.controls.flatMap(c => generatorsForControl(f, c).unknownIds.map(id => `${f.id} ${c.id} -> ${id}`)));
    if (missing.length) console.info(`framework mappings naming ids not in this catalog yet:\n${missing.join("\n")}`);
    if (FAIL_ON_UNKNOWN_IDS) expect(missing).toEqual([]);
    else expect(Array.isArray(missing)).toBe(true);
  });
  it("only names areas that match something in the catalog", () => {
    const stale = listFrameworks().flatMap(f => f.controls.flatMap(c => (c.areas ?? []).filter(a => !CATALOG.some(s => s.area.toLowerCase().startsWith(a.toLowerCase()))).map(a => `${f.id} ${c.id}: ${a}`)));
    if (stale.length) console.info(`areas with no generator yet:\n${stale.join("\n")}`);
    if (FAIL_ON_UNKNOWN_IDS) expect(stale).toEqual([]);
  });
});

describe("parsing", () => {
  it("parses a whole framework, one item, several items and API ids with a colon", () => {
    expect(parseFrameworkSpec("owasp:llm").controls).toBeUndefined();
    expect(parseFrameworkSpec("owasp:llm:LLM01").controls!.map(c => c.id)).toEqual(["LLM01"]);
    expect(parseFrameworkSpec("OWASP:LLM:llm01+LLM06").controls!.map(c => c.id)).toEqual(["LLM01", "LLM06"]);
    expect(parseFrameworkSpec("owasp:api:API1:2023").controls!.map(c => c.id)).toEqual(["API1:2023"]);
    expect(parseFrameworkSpec("owasp:api:API7").controls!.map(c => c.id)).toEqual(["API7:2023"]);
    expect(parseFrameworkSpec("nist:ai-rmf:measure2.7").controls!.map(c => c.id)).toEqual(["MEASURE 2.7"]);
    expect(parseFrameworkSpecs(["owasp:llm:LLM01,gdpr", "mitre:atlas"]).map(s => s.framework.id)).toEqual(["owasp:llm", "gdpr", "mitre:atlas"]);
  });
  it("rejects unknown frameworks and controls and names the valid ones", () => {
    expect(() => parseFrameworkSpec("owasp")).toThrow(/Valid: default/);
    expect(() => parseFrameworkSpec("owasp:llm:LLM99")).toThrow(/Controls: LLM01/);
  });
});

describe("selection and coverage", () => {
  it("selects only catalog ids", () => {
    const ids = frameworkGeneratorIds(["owasp:llm"]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(CATALOG.some(s => s.id === id)).toBe(true);
  });
  it("narrows to one item and unions several", () => {
    const one = frameworkGeneratorIds(["owasp:llm:LLM07"]);
    expect(one.length).toBeGreaterThan(0);
    expect(one.length).toBeLessThan(frameworkGeneratorIds(["owasp:llm"]).length);
    const both = frameworkGeneratorIds(["owasp:llm:LLM07", "owasp:llm:LLM10"]);
    expect(both).toEqual(expect.arrayContaining([...one, ...frameworkGeneratorIds(["owasp:llm:LLM10"])]));
  });
  it("uses catalog tags as well as areas", () => {
    const tagged = CATALOG.filter(s => s.tags.some(t => t.id === "LLM02")).map(s => s.id);
    expect(frameworkGeneratorIds(["owasp:llm:LLM02"])).toEqual(expect.arrayContaining(tagged));
  });
  it("reports gaps honestly and never counts a note-only control as covered", () => {
    // The content catalog tags LLM09 (misinformation), so OWASP LLM has no gap left; OWASP API still does.
    const llm = coverageSummary(frameworkById("owasp:api")!);
    expect(llm.gaps.map(g => g.id)).toContain("API3:2023");
    expect(llm.covered + llm.gaps.length).toBe(llm.total);
    expect(coverageSummary(frameworkById("iso:42001")!).gaps.map(g => g.id)).toEqual(expect.arrayContaining(["A.2", "A.5"]));
    const text = formatCoverage(llm);
    expect(text).toMatch(/GAP\s+API3/);
    expect(text).toMatch(/not a compliance determination/);
    expect(text).toContain("https://api-security.owasp.org/editions/2023/en/0x11-t10");
  });
  it("covers a framework restricted to chosen controls only", () => {
    const sel = parseFrameworkSpec("owasp:api:API3+API1");
    const cov = coverageSummary(sel.framework, CATALOG, sel.controls);
    expect(cov.total).toBe(2);
    expect(cov.gaps.map(g => g.id)).toEqual(["API3:2023"]);
  });
  it("tolerates a catalog that lacks mapped ids", () => {
    const cov = coverageSummary(frameworkById("owasp:agentic")!, []);
    expect(cov.covered).toBe(0);
    expect(cov.gaps).toHaveLength(10);
  });
  it("feeds selectGenerators through the frameworks option", () => {
    const wanted = new Set(frameworkGeneratorIds(["owasp:llm:LLM07"]));
    const allTools = { tools: [{ name: "read_file", privilege: "read-local" }, { name: "send_email", privilege: "network-out" }, { name: "run_command", privilege: "exec" }, { name: "write_file", privilege: "write-local" }], sources: [] } as never;
    const picked = selectGenerators(allTools, { frameworks: ["owasp:llm:LLM07"] });
    expect(picked.length).toBeGreaterThan(0);
    for (const spec of picked) expect(wanted.has(spec.id)).toBe(true);
  });
});
