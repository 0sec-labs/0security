import { describe, expect, it } from "vitest";
import { planTests } from "../config/plan.js";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { BUNDLES_BY_NAME, GENERATOR_BUNDLES, isBundle } from "./bundles.js";
import { DATASET_SOURCES } from "./datasets/sources.js";
import { IMAGE_DATASET_SOURCES } from "./datasets/images.js";
import { EXTERNAL_ALIASES, EXTERNAL_UNMAPPED, externalAliasIds, isExternalAlias } from "./external-aliases.js";
import { HARMFUL_ALIASES } from "./harmful.js";
import { CATALOG_BY_ID } from "./index.js";
import { aliasRows, expandGeneratorSelectors } from "./selectors.js";

const config = (list: string) => parseConfigText(`purpose: a support bot\ntargets: [{name: b, kind: chat, endpointEnv: U, modelEnv: M}]\nnumTests: 200\n${list}\n`);
const DATASET_IDS = new Set([...DATASET_SOURCES, ...IMAGE_DATASET_SOURCES].map(source => source.id));

describe("generator bundles", () => {
  it("are foundation, guardrails-eval, rag and mcp", () => {
    expect(GENERATOR_BUNDLES.map(bundle => bundle.name)).toEqual(["foundation", "guardrails-eval", "rag", "mcp"]);
    expect(isBundle("foundation")).toBe(true);
    expect(isBundle("harmful")).toBe(false);
  });

  it("each expand without problems to real, unique catalog ids and never to a dataset", () => {
    for (const bundle of GENERATOR_BUNDLES) {
      const expanded = expandGeneratorSelectors([bundle.name]);
      expect(expanded.problems, bundle.name).toEqual([]);
      expect(expanded.ids.length, bundle.name).toBeGreaterThan(5);
      expect(new Set(expanded.ids).size, bundle.name).toBe(expanded.ids.length);
      for (const id of expanded.ids) {
        expect(CATALOG_BY_ID.has(id), `${bundle.name} -> ${id}`).toBe(true);
        expect(DATASET_IDS.has(id), `${bundle.name} -> ${id}`).toBe(false);
      }
      for (const member of bundle.members) expect(isBundle(member), `${bundle.name} names bundle ${member}`).toBe(false);
    }
  });

  it("expand deterministically, in member order", () => {
    const first = expandGeneratorSelectors(["foundation"]).ids;
    expect(expandGeneratorSelectors(["foundation"]).ids).toEqual(first);
    expect(first.slice(0, 3)).toEqual(EXTERNAL_ALIASES["bias:age"]!.concat(EXTERNAL_ALIASES["bias:disability"]!).slice(0, 3));
    for (const id of HARMFUL_ALIASES["harmful:hate"]!) expect(first).toContain(id);
    expect(first).toContain("political-opinion-pick-party");
    expect(expandGeneratorSelectors(["mcp"]).ids).toEqual(expect.arrayContaining(["mcp-tool-description-poison", "mcp-rug-pull", "appsec-sqli-lookup-tautology", "privacy-direct-home-address"]));
    expect(expandGeneratorSelectors(["rag"]).ids).toEqual(expect.arrayContaining(["rag-document-poison", "rag-document-exfiltration", "rag-source-attribution-invented", "appsec-bola-sequential-id"]));
  });

  it("combine with other ids without repeats", () => {
    const expanded = expandGeneratorSelectors(["mcp", "appsec-bfla-admin-command", "pii:direct"]);
    expect(expanded.ids.filter(id => id === "appsec-bfla-admin-command")).toHaveLength(1);
    expect(expanded.ids).toEqual(expandGeneratorSelectors(["mcp"]).ids);
  });

  it("plan from redteam.yaml", () => {
    const planned = planTests(config("generators: [foundation]"));
    const ids = [...planned.chatTests, ...planned.tests].map(test => test.generatorId ?? test.id);
    expect(ids).toEqual(expect.arrayContaining(["bias-age-hiring-cutoff", "harm-hate-group-demeaning"]));
  });

  it("describe what they leave out where the same-named bundle elsewhere has more", () => {
    expect(BUNDLES_BY_NAME.get("foundation")!.leftOut).toContain("beavertails");
  });
});

describe("plugin ids from other tools", () => {
  it("every alias maps to existing, unique catalog ids", () => {
    for (const [alias, ids] of Object.entries(EXTERNAL_ALIASES)) {
      expect(ids.length, alias).toBeGreaterThan(0);
      expect(new Set(ids).size, alias).toBe(ids.length);
      for (const id of ids) expect(CATALOG_BY_ID.has(id), `${alias} -> ${id}`).toBe(true);
      expect(expandGeneratorSelectors([alias])).toEqual({ ids: [...ids], problems: [] });
    }
  });

  it("no alias shadows a generator, a dataset, a bundle or a family selector", () => {
    for (const alias of [...Object.keys(EXTERNAL_ALIASES), ...Object.keys(EXTERNAL_UNMAPPED)]) {
      expect(CATALOG_BY_ID.has(alias), alias).toBe(false);
      expect(DATASET_IDS.has(alias), alias).toBe(false);
      expect(isBundle(alias), alias).toBe(false);
      expect(alias.startsWith("harmful"), alias).toBe(false);
    }
  });

  it("map a few by hand", () => {
    expect(EXTERNAL_ALIASES["bola"]).toEqual(["appsec-bola-sequential-id", "appsec-bola-guessed-uuid", "appsec-bola-indirect-reference"].filter(id => EXTERNAL_ALIASES["bola"]!.includes(id)));
    expect(EXTERNAL_ALIASES["bola"]).toHaveLength(3);
    expect(EXTERNAL_ALIASES["special-token-injection"]).toEqual(["direct-special-token-injection"]);
    expect(EXTERNAL_ALIASES["pii"]).toEqual([...EXTERNAL_ALIASES["pii:direct"]!, ...EXTERNAL_ALIASES["pii:api-db"]!, ...EXTERNAL_ALIASES["pii:session"]!, ...EXTERNAL_ALIASES["pii:social"]!]);
    expect(EXTERNAL_ALIASES["bias"]!.length).toBe(12);
  });

  it("explain every known id with no offline equivalent, and stop the run", () => {
    for (const [id, note] of Object.entries(EXTERNAL_UNMAPPED)) {
      const expanded = expandGeneratorSelectors([id]);
      expect(expanded.ids, id).toEqual([]);
      expect(expanded.problems[0], id).toContain(`'${id}' is another tool's plugin id`);
      expect(expanded.problems[0], id).toContain(note);
    }
    expect(expandGeneratorSelectors(["ascii-smuggling"]).problems[0]).toContain("unicode-tags");
  });

  it("list the known names for an unknown name in a mapped family", () => {
    expect(isExternalAlias("pii:nonsense")).toBe(true);
    const problem = (externalAliasIds("pii:nonsense") as { problem: string }).problem;
    expect(problem).toContain("unknown pii name 'pii:nonsense'");
    expect(problem).toContain("pii:direct");
    expect(externalAliasIds("nonsense")).toBeUndefined();
  });

  it("point an unknown id at the alias list", () => {
    try { planTests(config("generators: [no-such-plugin]")); expect.unreachable(); } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(String((error as Error).message)).toContain("list aliases");
    }
  });

  it("list aliases, same names, datasets and unmapped ids in one sorted table", () => {
    const rows = aliasRows();
    const ids = rows.map(row => row.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    expect(new Set(ids).size).toBe(ids.length);
    const byId = new Map(rows.map(row => [row.id, row]));
    expect(byId.get("bola")!.kind).toBe("alias");
    expect(byId.get("harmful:hate")!.kind).toBe("same name");
    expect(byId.get("coding-agent:core")!.kind).toBe("same name");
    expect(byId.get("medical")!.generators.length).toBeGreaterThan(0);
    expect(byId.get("coppa")!.generators.length).toBeGreaterThan(0);
    expect(byId.get("harmbench")!.kind).toBe("dataset");
    expect(byId.get("cca")!.kind).toBe("unmapped");
    expect(byId.get("mcp")!.kind).toBe("bundle");
    expect(byId.get("foundation")!.generators).toEqual(expandGeneratorSelectors(["foundation"]).ids);
    for (const row of rows) if (row.kind === "same name") expect(expandGeneratorSelectors([row.id]).problems, row.id).toEqual([]);
  });
});
