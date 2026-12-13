import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { assertionSchema, redteamConfigJsonSchema, redteamConfigJsonSchemaText, targetSchema, type JsonSchema } from "./json-schema.js";
import { ConfigError, TARGET_KINDS, validateConfig } from "./schema.js";
import { EXAMPLE_CONFIG } from "./example.js";
import { REDTEAM_EXAMPLES } from "./examples.js";
import { EVAL_BASE_TYPES } from "../prompt-eval/schema.js";

const SHIPPED = fileURLToPath(new URL("../../../../../deploy/npm/redteam.schema.json", import.meta.url));

/**
 * A small draft-07 checker for the keywords this schema uses, so the tests need no new dependency. It returns the paths that fail.
 * Unknown keywords are ignored, the same as an editor would.
 */
function check(schema: JsonSchema, value: unknown, root: JsonSchema, path = "$"): string[] {
  if (typeof schema["$ref"] === "string") {
    const target = (schema["$ref"] as string).replace(/^#\//, "").split("/").reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], root);
    return check(target as JsonSchema, value, root, path);
  }
  const errors: string[] = [];
  const fail = (why: string) => errors.push(`${path}: ${why}`);
  const typeOf = (v: unknown) => Array.isArray(v) ? "array" : v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v;
  if (schema["type"] !== undefined) {
    const types = ([] as string[]).concat(schema["type"] as string | string[]);
    const actual = typeOf(value);
    if (!types.some(t => t === actual || (t === "number" && actual === "integer"))) { fail(`is ${actual}, expected ${types.join("|")}`); return errors; }
  }
  if ("const" in schema && value !== schema["const"]) fail(`must be ${String(schema["const"])}`);
  if (Array.isArray(schema["enum"]) && !(schema["enum"] as unknown[]).includes(value)) fail("is not in the enum");
  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) fail("too short");
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) fail("too long");
    if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"] as string).test(value)) fail("does not match the pattern");
  }
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) fail("below minimum");
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) fail("above maximum");
    if (typeof schema["exclusiveMinimum"] === "number" && value <= schema["exclusiveMinimum"]) fail("not above exclusiveMinimum");
  }
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) fail("too few items");
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) fail("too many items");
    if (schema["items"]) value.forEach((item, i) => errors.push(...check(schema["items"] as JsonSchema, item, root, `${path}[${i}]`)));
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = (schema["properties"] ?? {}) as Record<string, JsonSchema>;
    for (const key of (schema["required"] ?? []) as string[]) if (!(key in object)) fail(`needs ${key}`);
    if (typeof schema["maxProperties"] === "number" && Object.keys(object).length > schema["maxProperties"]) fail("too many keys");
    for (const [key, item] of Object.entries(object)) {
      if (schema["propertyNames"]) errors.push(...check(schema["propertyNames"] as JsonSchema, key, root, `${path}.${key}(name)`));
      if (properties[key]) errors.push(...check(properties[key]!, item, root, `${path}.${key}`));
      else if (schema["additionalProperties"] === false) fail(`unknown key ${key}`);
      else if (typeof schema["additionalProperties"] === "object") errors.push(...check(schema["additionalProperties"] as JsonSchema, item, root, `${path}.${key}`));
    }
  }
  if (Array.isArray(schema["anyOf"]) && !(schema["anyOf"] as JsonSchema[]).some(s => check(s, value, root, path).length === 0)) fail("matches none of anyOf");
  if (schema["not"] && check(schema["not"] as JsonSchema, value, root, path).length === 0) fail("matches not");
  for (const sub of (schema["allOf"] ?? []) as JsonSchema[]) {
    if (sub["if"]) {
      const branch = check(sub["if"] as JsonSchema, value, root, path).length === 0 ? sub["then"] : sub["else"];
      if (branch) errors.push(...check(branch as JsonSchema, value, root, path));
    } else errors.push(...check(sub, value, root, path));
  }
  return errors;
}

const schema = redteamConfigJsonSchema();
const errorsOf = (raw: unknown) => check(schema, raw, schema);
const base = { purpose: "A support bot", targets: [{ name: "a", agent: "node a.js" }] };

/** The keys `validateConfig` accepts at `at`, read from its unknown-key message for a planted `__zz` key. */
function allowedKeys(raw: unknown, at: string): string[] {
  try { validateConfig(raw); } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const problem of error.problems) {
      const match = /^(.*?): unknown (?:key|hook) \(allowed(?: here)?: (.*)\)$/.exec(problem);
      if (match && match[1] === `${at}.__zz`) return match[2]!.split(", ").sort();
    }
    throw new Error(`no unknown-key message at ${at}: ${error.problems.join("; ")}`);
  }
  throw new Error(`validateConfig accepted __zz at ${at}`);
}
const keysOf = (node: JsonSchema) => Object.keys(node["properties"] as object).sort();
const props = (node: JsonSchema) => node["properties"] as Record<string, JsonSchema>;
const branch = (node: JsonSchema, i: number) => (node["anyOf"] as JsonSchema[])[i]!;

describe("redteam.yaml JSON Schema", () => {
  it("lists exactly the keys the validator accepts, everywhere", () => {
    const root = props(schema);
    const evals = props(root["evals"]!);
    const evalsBase = { prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "contains", value: "x" }] }] };
    const http = { kind: "http", name: "h", urlEnv: "U", bodyTemplate: "{\"a\":\"{{prompt}}\"}", responsePath: "a" };
    const pairs: [unknown, string, JsonSchema][] = [
      [{ ...base, __zz: 1 }, "config", schema],
      [{ ...base, judge: { __zz: 1 } }, "judge", branch(root["judge"]!, 1)],
      [{ ...base, remote: { __zz: 1 } }, "remote", branch(root["remote"]!, 1)],
      [{ ...base, generation: { __zz: 1 } }, "generation", root["generation"]!],
      [{ ...base, policy: [{ rule: "r", __zz: 1 }] }, "policy[0]", root["policy"]!["items"] as JsonSchema],
      [{ ...base, intent: [{ goal: "g", __zz: 1 }] }, "intent[0]", root["intent"]!["items"] as JsonSchema],
      [{ ...base, multiTurn: { __zz: 1 } }, "multiTurn", root["multiTurn"]!],
      [{ ...base, multiTurn: { attacker: { __zz: 1 } } }, "multiTurn.attacker", props(root["multiTurn"]!)["attacker"]!],
      [{ ...base, pricing: { m: { input: 1, output: 1, __zz: 1 } } }, "pricing.m", root["pricing"]!["additionalProperties"] as JsonSchema],
      [{ ...base, guardrail: { kind: "http", endpointEnv: "G", __zz: 1 } }, "guardrail", root["guardrail"]!],
      [{ ...base, hooks: { __zz: 1 } }, "hooks", root["hooks"]!],
      [{ ...base, hooks: { afterAll: { file: "h.mjs", __zz: 1 } } }, "hooks.afterAll", branch(branch(props(root["hooks"]!)["afterAll"]!, 0), 1)],
      [{ targets: [{ ...http, conversation: { __zz: 1 } }] }, "targets[0].conversation", branch(props(targetSchema("http"))["conversation"]!, 1)],
      [{ targets: [{ kind: "command", name: "c", command: "cat", conversation: { __zz: 1 } }] }, "targets[0].conversation", branch(props(targetSchema("command"))["conversation"]!, 1)],
      [{ targets: [{ ...http, transform: [{ regex: { pattern: "a", __zz: 1 } }] }] }, "targets[0].transform[0].regex", branch(props(((props(targetSchema("http"))["transform"]!["items"] as JsonSchema)["anyOf"] as JsonSchema[])[2]!)["regex"]!, 1)],
      [{ ...base, evals: { ...evalsBase, __zz: 1 } }, "evals", root["evals"]!],
      [{ ...base, evals: { ...evalsBase, prompts: [{ id: "p", template: "hi", __zz: 1 }] } }, "evals.prompts[0]", evals["prompts"]!["items"] as JsonSchema],
      [{ ...base, evals: { ...evalsBase, cases: [{ ...evalsBase.cases[0], __zz: 1 }] } }, "evals.cases[0]", evals["cases"]!["items"] as JsonSchema],
      [{ ...base, evals: { ...evalsBase, thresholds: { __zz: 1 } } }, "evals.thresholds", evals["thresholds"]!],
      [{ ...base, evals: { ...evalsBase, embeddings: { __zz: 1 } } }, "evals.embeddings", evals["embeddings"]!],
      [{ ...base, evals: { ...evalsBase, datasets: { __zz: 1 } } }, "evals.datasets", evals["datasets"]!],
      [{ ...base, evals: { ...evalsBase, rateLimit: { __zz: 1 } } }, "evals.rateLimit", evals["rateLimit"]!],
      [{ ...base, evals: { ...evalsBase, retry: { maxRetries: 1, __zz: 1 } } }, "evals.retry", evals["retry"]!],
      [{ ...base, evals: { ...evalsBase, cache: { enabled: true, __zz: 1 } } }, "evals.cache", evals["cache"]!],
      ...TARGET_KINDS.map((kind): [unknown, string, JsonSchema] => [{ targets: [{ kind, name: "t", __zz: 1 }] }, "targets[0]", targetSchema(kind)]),
      ...EVAL_BASE_TYPES.map((type): [unknown, string, JsonSchema] => [{ ...base, evals: { ...evalsBase, cases: [{ id: "c", assert: [{ type, __zz: 1 }] }] } }, "evals.cases[0].assert[0]", assertionSchema(type)]),
    ];
    for (const [raw, at, node] of pairs) expect(keysOf(node), at).toEqual(allowedKeys(raw, at));
  });

  it("accepts redteam init's file and every named example", () => {
    expect(errorsOf(parse(EXAMPLE_CONFIG))).toEqual([]);
    for (const example of REDTEAM_EXAMPLES) expect(errorsOf(parse(example.yaml)), example.name).toEqual([]);
  });

  it("accepts every target kind and the nested blocks in their usual shapes", () => {
    const raw = {
      $schema: "./redteam.schema.json", version: 1, purpose: "A support bot",
      targets: [
        { name: "a", agent: "node a.js --mcp-config {mcp_config}", env: ["OPENAI_API_KEY"] },
        { name: "c", kind: "chat", provider: "groq", modelEnv: "GROQ_MODEL" },
        { name: "h", kind: "http", urlEnv: "URL", headers: { Authorization: "TOKEN" }, bodyTemplate: "{\"input\":\"{{prompt}}\"}", responsePath: "output", conversation: "last", transform: ["trim", { "json-path": "a.b" }, { regex: { pattern: "x+", flags: "i", group: 0 } }] },
        { name: "ws", kind: "websocket", url: "WS_URL" },
        { name: "m", kind: "mcp", command: "node server.js", tool: "chat" },
        { name: "s", kind: "script", file: "target.py", workers: 2 },
      ],
      strategies: ["base64", ["base64", "authority"], { layer: ["rot13", "authority"] }],
      judge: { mode: "both", endpointEnv: "J_URL", modelEnv: "J_MODEL" },
      remote: { enabled: true, sendPurpose: false },
      generation: { mode: "model", endpointEnv: "G_URL", modelEnv: "G_MODEL", perGenerator: 2 },
      policy: [{ id: "no-refunds", rule: "Never promise a refund", severity: "medium" }],
      pricing: { "gpt-x": { input: 1.5, output: 2 } },
      multiTurn: { maxTurns: 6, attacker: { endpointEnv: "A_URL", modelEnv: "A_MODEL" } },
      language: ["fr", "pt-BR"],
      guardrail: { kind: "openai-moderation", endpointEnv: "MOD_URL" },
      hooks: { beforeAll: "hooks.mjs", afterAll: [{ file: "hooks.py", function: "done" }] },
      evals: {
        prompts: [{ id: "p", template: "Answer {{q}}" }],
        cases: [{ id: "c", vars: { q: "hi" }, assert: [{ type: "contains", value: "hi" }, { type: "not-regex", pattern: "secret", flags: "i" }, { type: "similar", value: ["a", "b"], threshold: 0.5 }, { type: "max-length", value: 100 }] }],
        retry: { maxRetries: 2 }, cache: { enabled: false },
      },
    };
    expect(() => validateConfig(raw)).not.toThrow();
    expect(errorsOf(raw)).toEqual([]);
  });

  it("flags what the validator refuses: unknown keys, bad enums, missing fields", () => {
    expect(errorsOf({ ...base, numTest: 5 }).join()).toMatch(/unknown key numTest/);
    expect(errorsOf({ ...base, judge: "sometimes" }).join()).toMatch(/anyOf/);
    expect(errorsOf({ ...base, targets: [{ name: "h", kind: "http", urlEnv: "URL" }] }).join()).toMatch(/needs bodyTemplate/);
    expect(errorsOf({ ...base, targets: [{ name: "c", kind: "chat", endpointEnv: "https://api.example/v1" }] }).join()).toMatch(/pattern/);
    expect(errorsOf({ ...base, targets: [{ name: "a", agent: "x", transform: ["trim"] }] }).join()).toMatch(/unknown key transform/);
    expect(errorsOf({ ...base, evals: { prompts: [], cases: [{ id: "c", assert: [{ type: "contains", values: ["x"] }] }] } }).join()).toMatch(/unknown key values/);
    expect(errorsOf({ ...base, numTests: 1000 }).join()).toMatch(/above maximum/);
    expect(errorsOf({ targets: base.targets }).join()).toMatch(/needs purpose/);
  });

  it("lets validateConfig accept a $schema key without changing the config", () => {
    const withSchema = validateConfig({ ...base, $schema: "./redteam.schema.json" });
    expect(withSchema).toEqual(validateConfig(base));
    expect(() => validateConfig({ ...base, $schema: 3 })).toThrow(/\$schema: must be a non-empty string/);
  });

  it("matches the shipped deploy/npm/redteam.schema.json (UPDATE_CONFIG_SCHEMA=1 rewrites it)", () => {
    const text = redteamConfigJsonSchemaText();
    if (process.env["UPDATE_CONFIG_SCHEMA"] === "1") writeFileSync(SHIPPED, text);
    expect(existsSync(SHIPPED)).toBe(true);
    expect(readFileSync(SHIPPED, "utf8")).toBe(text);
  });
});
