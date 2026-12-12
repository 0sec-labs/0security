import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { EVALS_CONFIG_KEYS } from "../prompt-eval/schema.js";
import { EVAL_BASE_TYPES } from "../prompt-eval/assertions/types.js";
import { EXAMPLE_CONFIG } from "./example.js";
import { buildRedteamConfigSchema } from "./json-schema.js";
import { parseConfigText, REDTEAM_CONFIG_KEYS, TARGET_KINDS } from "./schema.js";

function createValidator() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(buildRedteamConfigSchema());
}

describe("redteam.yaml JSON Schema", () => {
  it("compiles cleanly and accepts EXAMPLE_CONFIG", () => {
    const validate = createValidator();
    const parsed = parseYaml(EXAMPLE_CONFIG);
    const ok = validate(parsed);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
    expect(EXAMPLE_CONFIG).toContain("# yaml-language-server: $schema=./node_modules/0security/schemas/redteam.schema.json");
  });

  it("accepts all 9 target kinds and a full evals block", () => {
    const validate = createValidator();
    const config = {
      $schema: "./node_modules/0security/schemas/redteam.schema.json",
      version: 1,
      purpose: "Customer support bot",
      targets: [
        { name: "a1", agent: "node agent.js {mcp_config}", env: ["OPENAI_API_KEY"] },
        { kind: "chat", name: "c1", provider: "openai", modelEnv: "OPENAI_MODEL" },
        { kind: "command", name: "cmd1", command: "python bot.py" },
        { kind: "http", name: "h1", urlEnv: "TARGET_URL", bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "answer" },
        { kind: "anthropic", name: "ant1", modelEnv: "ANTHROPIC_MODEL", apiKeyEnv: "ANTHROPIC_API_KEY" },
        { kind: "bedrock", name: "bed1", regionEnv: "AWS_REGION", modelEnv: "BEDROCK_MODEL" },
        { kind: "script", name: "s1", file: "./target.mjs", function: "callApi" },
        { kind: "websocket", name: "w1", url: "ws://localhost:8080" },
        { kind: "mcp", name: "m1", command: "node mcp.js", tool: "search" },
      ],
      judge: { mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL" },
      evals: {
        prompts: [{ id: "p1", template: "Answer {{q}}" }],
        cases: [
          {
            id: "c1",
            vars: { q: "hi" },
            assert: [
              { type: "contains", value: "hello" },
              { type: "not-regex", pattern: "secret", flags: "i" },
              { type: "llm-rubric", rubricId: "financial", threshold: 0.8 },
            ],
          },
        ],
      },
    };
    const ok = validate(config);
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
    expect(() => parseConfigText(JSON.stringify({ $schema: "./node_modules/0security/schemas/redteam.schema.json", version: 1, purpose: "Support bot", targets: [{ name: "a1", agent: "node agent.js {mcp_config}" }] }))).not.toThrow();
  });

  it("rejects unknown top-level keys, unknown target kinds, and unknown assertion types", () => {
    const validate = createValidator();
    expect(validate({ version: 1, unknownRootKey: true })).toBe(false);
    expect(validate({ version: 1, targets: [{ kind: "unknown-kind", name: "x" }] })).toBe(false);
    expect(validate({
      version: 1,
      evals: {
        prompts: [{ id: "p1", template: "hi" }],
        cases: [{ id: "c1", assert: [{ type: "not-a-real-assertion" }] }],
      },
    })).toBe(false);
  });

  it("stays in sync with REDTEAM_CONFIG_KEYS, TARGET_KINDS, EVALS_CONFIG_KEYS, and EVAL_BASE_TYPES", () => {
    const schema = buildRedteamConfigSchema() as {
      properties: Record<string, unknown>;
      definitions: {
        Target: { oneOf: { properties: { kind?: { const?: string } } }[] };
        EvalsConfig: { properties: Record<string, unknown> };
        EvalAssertion: { oneOf: { properties: { type: { enum: string[] } } }[] };
      };
    };

    for (const key of REDTEAM_CONFIG_KEYS) {
      expect(schema.properties, `root key ${key}`).toHaveProperty(key);
    }
    for (const key of EVALS_CONFIG_KEYS) {
      expect(schema.definitions.EvalsConfig.properties, `evals key ${key}`).toHaveProperty(key);
    }
    const targetKindsInSchema = schema.definitions.Target.oneOf.map(t => t.properties.kind?.const);
    for (const kind of TARGET_KINDS) {
      expect(targetKindsInSchema).toContain(kind);
    }
    const assertionTypesInSchema = new Set(schema.definitions.EvalAssertion.oneOf.flatMap(v => v.properties.type.enum));
    for (const base of EVAL_BASE_TYPES) {
      expect(assertionTypesInSchema.has(base), base).toBe(true);
      expect(assertionTypesInSchema.has(`not-${base}`), `not-${base}`).toBe(true);
    }
  });

  it("matches committed schemas/redteam.schema.json", () => {
    const schemaFile = resolve(process.cwd(), "../../schemas/redteam.schema.json");
    if (!existsSync(schemaFile)) return;
    const onDisk = readFileSync(schemaFile, "utf8").replace(/\r\n/g, "\n");
    const generated = `${JSON.stringify(buildRedteamConfigSchema(), null, 2)}\n`;
    expect(onDisk).toBe(generated);
  });
});
