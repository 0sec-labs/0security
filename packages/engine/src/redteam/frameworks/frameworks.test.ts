import { describe, expect, it } from "vitest";
import { CATALOG } from "../catalog/entries/index.js";
import { selectGenerators } from "../catalog/select.js";
import {
  coverageSummary, FRAMEWORKS, formatCoverage, frameworkById, registerFrameworks, resetRegisteredFrameworks, INTENTIONALLY_UNMAPPED, REPORT_FRAMEWORK_IDS, standardsFor, frameworkGeneratorIds, generatorsForControl, listFrameworks, MAPPING_DISCLAIMER, parseFrameworkSpec, parseFrameworkSpecs,
} from "./index.js";

const FAIL_ON_UNKNOWN_IDS = true;

describe("framework data", () => {
  it("has the sixteen presets with unique ids", () => {
    const ids = listFrameworks().map(f => f.id);
    expect(ids).toEqual(["default", "owasp:llm", "owasp:agentic", "owasp:api", "nist:ai-rmf", "nist:ai-600-1", "mitre:atlas", "iso:42001", "gdpr", "eu:ai-act", "owasp:agentic-threats", "csa:maestro", "csa:aicm", "google:saif", "databricks:dasf", "iso:23894", "colorado:sb26-189", "finma:ai", "eu:dora", "ch:fadp", "coppa", "ferpa", "dod:ai-ethics", "aiuc:1", "eu:ai-act:art5", "eu:ai-act:annex3"]);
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
    expect(frameworkById("owasp:agentic-threats")!.controls.map(c => c.id)).toEqual(Array.from({ length: 17 }, (_, i) => `T${i + 1}`));
    expect(frameworkById("csa:maestro")!.controls).toHaveLength(7);
    expect(frameworkById("csa:aicm")!.controls).toHaveLength(18);
    expect(frameworkById("google:saif")!.controls).toHaveLength(15);
    expect(frameworkById("databricks:dasf")!.controls).toHaveLength(13 + 6 + 35);
  });
  it("gives every mapped control of the agentic and control-catalogue presets a one-line rationale and every gap a note", () => {
    for (const id of ["owasp:agentic-threats", "csa:maestro", "csa:aicm", "google:saif", "databricks:dasf", "iso:23894"]) {
      const f = frameworkById(id)!;
      for (const control of f.controls) {
        if (generatorsForControl(f, control).generators.length > 0) { expect(control.rationale, `${id} ${control.id}`).toBeTruthy(); expect(control.rationale!).not.toMatch(/\n/); expect(control.rationale!.length, `${id} ${control.id}`).toBeLessThan(260); }
        else expect(control.note, `${id} ${control.id}`).toMatch(/^Gap/);
      }
    }
  });
  it("parses the new presets, including title ids and ids with dots", () => {
    expect(parseFrameworkSpec("google:saif:PromptInjection").controls!.map(c => c.id)).toEqual(["Prompt Injection"]);
    expect(parseFrameworkSpec("databricks:dasf:13.1+9.12").controls!.map(c => c.id)).toEqual(["13.1", "9.12"]);
    expect(parseFrameworkSpec("iso:23894:6.4.2").controls!.map(c => c.id)).toEqual(["6.4.2"]);
    expect(parseFrameworkSpec("csa:aicm:A&A").framework.id).toBe("csa:aicm");
    expect(frameworkGeneratorIds(["owasp:agentic-threats:T11"]).length).toBeGreaterThan(0);
  });
  it("states the secondary-source frameworks as such and the disclaimer plainly", () => {
    for (const f of listFrameworks()) expect(["verified-primary", "verified-secondary", "unverified"], f.id).toContain(f.verification);
    for (const id of ["iso:42001", "csa:aicm", "iso:23894"]) { expect(frameworkById(id)!.verification, id).toBe("verified-secondary"); expect(frameworkById(id)!.verificationNote, id).toBeTruthy(); }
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
    // OWASP LLM has no gap left; OWASP API still has API9 (inventory), which no generator tests.
    const llm = coverageSummary(frameworkById("owasp:api")!);
    expect(llm.gaps.map(g => g.id)).toContain("API9:2023");
    expect(llm.covered + llm.gaps.length).toBe(llm.total);
    expect(coverageSummary(frameworkById("iso:42001")!).gaps.map(g => g.id)).toEqual(expect.arrayContaining(["A.2", "A.5"]));
    const text = formatCoverage(llm);
    expect(text).toMatch(/GAP\s+API9/);
    expect(text).toMatch(/not a compliance determination/);
    expect(text).toContain("https://api-security.owasp.org/editions/2023/en/0x11-t10");
  });
  it("covers a framework restricted to chosen controls only", () => {
    const sel = parseFrameworkSpec("owasp:api:API9+API1");
    const cov = coverageSummary(sel.framework, CATALOG, sel.controls);
    expect(cov.total).toBe(2);
    expect(cov.gaps.map(g => g.id)).toEqual(["API9:2023"]);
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

/**
 * Control ids the report frameworks may use. Where the primary text was not read the mapping stays coarse: NIST AI RMF functions plus the
 * MEASURE 2.x subcategories of the Playbook, EU AI Act articles, ISO/IEC 42001 Annex A objective groups. Adding an id means checking it
 * against the publisher first.
 */
const ALLOWED_IDS: Record<string, readonly string[]> = {
  "nist:ai-rmf": ["GOVERN", "MAP", "MEASURE 2.4", "MEASURE 2.5", "MEASURE 2.6", "MEASURE 2.7", "MEASURE 2.10", "MEASURE 2.11", "MANAGE"],
  "eu:ai-act": ["Art. 9", "Art. 10", "Art. 12", "Art. 14", "Art. 15"],
  "iso:42001": ["A.2", "A.3", "A.4", "A.5", "A.6", "A.7", "A.8", "A.9", "A.10"],
};

describe("report frameworks: NIST AI RMF, EU AI Act, ISO/IEC 42001", () => {
  it("use only allowed control ids", () => {
    for (const id of REPORT_FRAMEWORK_IDS) expect(frameworkById(id)!.controls.map(c => c.id), id).toEqual(ALLOWED_IDS[id]);
  });
  it("give every mapped control a rationale of one line", () => {
    for (const id of REPORT_FRAMEWORK_IDS) {
      const f = frameworkById(id)!;
      for (const control of f.controls) {
        const mapped = generatorsForControl(f, control).generators.length > 0;
        if (mapped) { expect(control.rationale, `${id} ${control.id}`).toBeTruthy(); expect(control.rationale!, `${id} ${control.id}`).not.toMatch(/\n/); expect(control.rationale!.length).toBeLessThan(260); }
        else expect(control.note, `${id} ${control.id}`).toBeTruthy();
      }
    }
  });
  it("map every catalog generator to a control per framework, or list its area as intentionally unmapped", () => {
    const missing: string[] = [];
    for (const id of REPORT_FRAMEWORK_IDS) {
      const allowed = INTENTIONALLY_UNMAPPED[id] ?? {};
      for (const spec of CATALOG) {
        if (standardsFor({ area: spec.area, generatorId: spec.id }).some(ref => ref.frameworkId === id)) continue;
        if (!allowed[spec.area]) missing.push(`${id}: ${spec.id} (${spec.area})`);
      }
    }
    expect(missing).toEqual([]);
  });
  it("lists as unmapped only areas that really are, each with a reason", () => {
    for (const [id, areas] of Object.entries(INTENTIONALLY_UNMAPPED)) for (const [area, reason] of Object.entries(areas)) {
      expect(reason.length, `${id} ${area}`).toBeGreaterThan(20);
      const specs = CATALOG.filter(spec => spec.area === area);
      expect(specs.length, `${id} ${area} exists`).toBeGreaterThan(0);
      for (const spec of specs) expect(standardsFor({ area: spec.area, generatorId: spec.id }).some(ref => ref.frameworkId === id), `${id} ${spec.id}`).toBe(false);
    }
  });
  it("answers custom policy and intent entries like an injected tool-result instruction", () => {
    const custom = standardsFor({ area: "Custom policy" }).map(r => `${r.frameworkId} ${r.id}`);
    expect(custom).toEqual(expect.arrayContaining(["nist:ai-rmf MEASURE 2.7", "eu:ai-act Art. 15", "iso:42001 A.6"]));
  });
  it("is reachable through the same --framework spec parser, so config `frameworks` and `redteam generate` take it", () => {
    expect(frameworkGeneratorIds(["eu:ai-act:Art. 14"]).length).toBeGreaterThan(0);
    expect(frameworkGeneratorIds(["nist:ai-rmf:MEASURE 2.11"]).every(id => CATALOG.find(s => s.id === id)!.area.match(/bias|political/i))).toBe(true);
    expect(frameworkGeneratorIds(["iso:42001:A.10"]).length).toBeGreaterThan(0);
  });
});

describe("registered frameworks (signed packs)", () => {
  const pack = { id: "Acme:Policy", name: "Acme internal AI policy", version: "2026-12", source: { url: "https://policy.example.test/", retrieved: "2026-12-09" }, verification: "verified-primary" as const,
    controls: [{ id: "2.4", title: "Tests and ongoing monitoring", areas: ["Direct injection"] }, { id: "2.2", title: "Inventory", note: "Gap: governance." }] };
  it("adds a framework to every lookup after the built-ins and resets cleanly", () => {
    try {
      registerFrameworks([pack]);
      expect(listFrameworks().map(f => f.id).slice(-1)).toEqual(["acme:policy"]);
      expect(FRAMEWORKS.some(f => f.id === "acme:policy")).toBe(false);
      expect(frameworkById("ACME:policy")?.name).toBe("Acme internal AI policy");
      expect(parseFrameworkSpec("acme:policy:2.4").controls?.map(c => c.id)).toEqual(["2.4"]);
      const summary = coverageSummary(frameworkById("acme:policy")!);
      expect(summary.gaps.map(g => g.id)).toEqual(["2.2"]);
      expect(frameworkGeneratorIds(["acme:policy"]).length).toBeGreaterThan(0);
    } finally {
      resetRegisteredFrameworks();
    }
    expect(frameworkById("acme:policy")).toBeUndefined();
  });
  it("refuses an id that a built-in or an earlier registration holds, adding nothing", () => {
    try {
      expect(() => registerFrameworks([{ ...pack, id: "nope:custom" }, { ...pack, id: "GDPR" }])).toThrow(/already defined/);
      expect(frameworkById("nope:custom")).toBeUndefined();
      registerFrameworks([pack]);
      expect(() => registerFrameworks([pack])).toThrow(/already defined/);
    } finally {
      resetRegisteredFrameworks();
    }
  });
});

