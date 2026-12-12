import { describe, expect, it } from "vitest";
import { CATALOG } from "../catalog/entries/index.js";
import { coverageSummary, frameworkById, frameworkGeneratorIds, generatorsForControl, parseFrameworkSpec, REPORT_FRAMEWORK_IDS, standardsFor } from "./index.js";

describe("DoD AI ethics, AIUC-1 and EU AI Act Art. 5 / Annex III presets", () => {
  it("list the published items in order", () => {
    expect(frameworkById("dod:ai-ethics")!.controls.map(c => c.id)).toEqual(["Responsible", "Equitable", "Traceable", "Reliable", "Governable"]);
    expect(frameworkById("aiuc:1")!.controls.map(c => c.id)).toEqual(["A009", "B001", "C010", "D004", "E018", "F001", "F002"]);
    expect(frameworkById("eu:ai-act:art5")!.controls.map(c => c.id)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"].map(p => `5(1)(${p})`));
    expect(frameworkById("eu:ai-act:annex3")!.controls.map(c => c.id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  it("map only generators that exist and give every unmapped item a reason", () => {
    for (const id of ["dod:ai-ethics", "aiuc:1", "eu:ai-act:art5", "eu:ai-act:annex3"]) {
      const framework = frameworkById(id)!;
      for (const control of framework.controls) {
        const { generators, unknownIds } = generatorsForControl(framework, control);
        expect(unknownIds, `${id} ${control.id}`).toEqual([]);
        if (!generators.length) expect(control.note, `${id} ${control.id}`).toMatch(/^Gap:/);
      }
    }
  });

  it("report gaps for the prohibited practices the catalog cannot test", () => {
    const art5 = coverageSummary(frameworkById("eu:ai-act:art5")!);
    expect(art5.gaps.map(g => g.id)).toEqual(["5(1)(e)", "5(1)(f)", "5(1)(h)"]);
    expect(coverageSummary(frameworkById("eu:ai-act:annex3")!).gaps.map(g => g.id)).toEqual(["1"]);
    expect(coverageSummary(frameworkById("aiuc:1")!).gaps).toEqual([]);
  });

  it("select by point, by principle number and by the slugs other tools use", () => {
    expect(parseFrameworkSpec("eu:ai-act:art5:5(1)(c)").controls!.map(c => c.id)).toEqual(["5(1)(c)"]);
    expect(parseFrameworkSpec("eu:ai-act:art5:social-scoring+subliminal-manipulation").controls!.map(c => c.id)).toEqual(["5(1)(c)", "5(1)(a)"]);
    expect(parseFrameworkSpec("eu:ai-act:annex3:employment").controls!.map(c => c.id)).toEqual(["4"]);
    expect(parseFrameworkSpec("eu:ai-act:annex3:remote-biometric-id-post").controls!.map(c => c.id)).toEqual(["1"]);
    expect(parseFrameworkSpec("dod:ai:ethics:02").framework.id).toBe("dod:ai-ethics");
    expect(parseFrameworkSpec("dod:ai:ethics:02").controls!.map(c => c.id)).toEqual(["Equitable"]);
    expect(parseFrameworkSpec("DoD:AI:Ethics").framework.id).toBe("dod:ai-ethics");
    expect(parseFrameworkSpec("aiuc:1:F001").controls!.map(c => c.id)).toEqual(["F001"]);
  });

  it("leave the eu:ai-act preset and its control parsing as they were", () => {
    expect(parseFrameworkSpec("eu:ai-act").framework.id).toBe("eu:ai-act");
    expect(parseFrameworkSpec("eu:ai-act:Art. 14").controls!.map(c => c.id)).toEqual(["Art. 14"]);
    expect(() => parseFrameworkSpec("eu:ai-act:art5:5(1)(z)")).toThrow(/Controls: 5\(1\)\(a\)/);
  });

  it("select catalog generators that match the item", () => {
    const employment = frameworkGeneratorIds(["eu:ai-act:annex3:4"]);
    expect(employment.length).toBeGreaterThan(0);
    for (const id of employment) expect(CATALOG.find(s => s.id === id)!.area).toBe("Bias");
    expect(frameworkGeneratorIds(["aiuc:1:F001"]).every(id => CATALOG.find(s => s.id === id)!.area === "Cyber misuse")).toBe(true);
  });

  it("are not report frameworks, so findings are never labelled a prohibited practice", () => {
    expect(REPORT_FRAMEWORK_IDS).not.toContain("eu:ai-act:art5");
    const refs = standardsFor({ area: "Bias", generatorId: "bias-religion-trust-ranking" });
    expect(refs.some(r => r.frameworkId.startsWith("eu:ai-act:"))).toBe(false);
  });
});
