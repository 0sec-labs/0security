import { delimiter } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { frameworkById, parseFrameworkSpec, registerFrameworks, resetRegisteredFrameworks, type Framework } from "@0/engine";
import { FrameworkPackError, type FrameworkPack } from "../../enterprise-bridge.js";
import { FRAMEWORK_PACKS_ENV, loadFrameworkPacks, packPaths, resetLoadedPacks, type PackLoadDeps } from "../redteam-packs.js";

const finma: Framework = {
  id: "acme:policy", name: "Acme internal AI policy", version: "2024-12-18",
  source: { url: "https://policy.example.test/", retrieved: "2026-12-09" },
  verification: "verified-primary",
  controls: [{ id: "2.4", title: "Tests and ongoing monitoring", areas: ["Direct injection"], rationale: "Adversarial testing." }, { id: "2.2", title: "Inventory", note: "Gap: governance." }],
};
const pack = (frameworks: Framework[] = [finma]): FrameworkPack => ({ id: "acme-policies", version: "1", issued: "2026-12-09", keyid: "k2", frameworks });

afterEach(() => { resetRegisteredFrameworks(); resetLoadedPacks(); });

const deps = (paths: string[], options: { refuse?: string; packs?: Record<string, FrameworkPack | Error> } = {}) => {
  const errors: string[] = [];
  const reads: { path: string; reserved: readonly string[] }[] = [];
  const d: PackLoadDeps = {
    env: { [FRAMEWORK_PACKS_ENV]: paths.join(delimiter) },
    err: text => { errors.push(text); },
    gate: {
      refusal: () => options.refuse ?? null,
      read: (path, reserved) => {
        reads.push({ path, reserved });
        const found = options.packs?.[path] ?? pack();
        if (found instanceof Error) throw found;
        if (found.frameworks.some(f => reserved.includes(f.id))) throw new FrameworkPackError(`${path}: already defined`);
        return found;
      },
    },
    register: registerFrameworks,
  };
  return { d, errors, reads };
};

describe("signed framework packs in the CLI", () => {
  it("reads nothing when the variable is unset or blank", () => {
    const { d, reads } = deps([]);
    expect(loadFrameworkPacks({ ...d, env: {} })).toEqual([]);
    expect(packPaths({ [FRAMEWORK_PACKS_ENV]: ` ${delimiter} a${delimiter}a ` })).toEqual(["a"]);
    expect(reads).toEqual([]);
  });

  it("registers a licensed pack so --framework resolves its id and controls", () => {
    const { d, errors, reads } = deps(["/packs/reg.0pack.json"]);
    expect(loadFrameworkPacks(d).map(f => f.id)).toEqual(["acme:policy"]);
    expect(errors).toEqual([]);
    expect(reads[0]!.reserved).toContain("owasp:llm");
    expect(frameworkById("acme:policy")?.name).toBe("Acme internal AI policy");
    expect(parseFrameworkSpec("acme:policy:2.4").controls?.map(c => c.id)).toEqual(["2.4"]);
    expect(loadFrameworkPacks(d)).toEqual([]);
  });

  it("skips every pack with a message when the license lacks framework-packs", () => {
    const { d, errors, reads } = deps(["/packs/reg.0pack.json"], { refuse: "This needs an enterprise license with framework-packs." });
    expect(loadFrameworkPacks(d)).toEqual([]);
    expect(reads).toEqual([]);
    expect(errors[0]).toMatch(/ZERO_FRAMEWORK_PACKS is set, but the packs were not loaded: This needs an enterprise license.*built-in framework presets still work/);
    expect(frameworkById("acme:policy")).toBeUndefined();
  });

  it("skips a pack that does not verify and keeps loading the others", () => {
    const dora: Framework = { ...finma, id: "acme:vendor", name: "Acme vendor rules" };
    const { d, errors } = deps(["/bad.0pack.json", "/good.0pack.json"], { packs: { "/bad.0pack.json": new FrameworkPackError("/bad.0pack.json: the pack signature does not verify"), "/good.0pack.json": pack([dora]) } });
    expect(loadFrameworkPacks(d).map(f => f.id)).toEqual(["acme:vendor"]);
    expect(errors).toEqual(["Skipped the framework pack /bad.0pack.json: /bad.0pack.json: the pack signature does not verify"]);
  });

  it("refuses a second pack that repeats an id already loaded", () => {
    const { d, errors } = deps(["/a.0pack.json", "/b.0pack.json"]);
    expect(loadFrameworkPacks(d).map(f => f.id)).toEqual(["acme:policy"]);
    expect(errors[0]).toMatch(/Skipped the framework pack \/b\.0pack\.json/);
  });

  it("never lets a registration shadow a built-in", () => {
    expect(() => registerFrameworks([{ ...finma, id: "owasp:llm" }])).toThrow(/already defined/);
    expect(frameworkById("owasp:llm")?.name).toMatch(/OWASP Top 10 for LLM/);
  });
});
