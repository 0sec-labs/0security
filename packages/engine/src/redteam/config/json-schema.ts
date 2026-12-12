import { CONVERSATION_MODES } from "../attacker/target-conversation.js";
import { CONVERSATION_KEYS, MULTI_TURN_KEYS } from "../attacker/multi-turn.js";
import { UNSAFEBENCH_CATEGORIES } from "../catalog/datasets/options.js";
import { RUBRICS } from "../judge-llm/rubrics.js";
import { AUDIO_FORMATS } from "../multimodal/audio.js";
import { IMAGE_VARIANTS } from "../multimodal/render.js";
import { SQL_STATEMENT_KINDS } from "../prompt-eval/assertions/shapes.js";
import { EVAL_BASE_TYPES, type EvalBaseType } from "../prompt-eval/assertions/types.js";
import { EVAL_ASSERTION_FIELDS, EVAL_SCORED_TYPES } from "../prompt-eval/assertions/validate.js";
import { EVAL_LIMITS, EVALS_CONFIG_KEYS } from "../prompt-eval/schema.js";
import { CACHE_LIMITS } from "../runner/cache.js";
import { RETRY_LIMITS } from "../runner/retry.js";
import { SCRIPT_SPEC_KEYS } from "../script-worker/spec.js";
import { MCP_TARGET_KEYS } from "../targets/mcp.js";
import { WEBSOCKET_TARGET_KEYS } from "../targets/websocket.js";
import { PROVIDER_IDS } from "./providers.js";
import {
  CONFIG_VERSION,
  GENERATION_LIMITS,
  GENERATION_MODES,
  JUDGE_MODES,
  LIMITS,
  RUN_LIMITS,
  SEVERITIES,
} from "./schema.js";

export const REDTEAM_SCHEMA_ID = "https://0security.dev/schemas/redteam.schema.json";

type JsonSchemaObject = Record<string, unknown>;

const ENV_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,63}$";
const ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$";

function envVarSchema(description: string): JsonSchemaObject {
  return { type: "string", pattern: ENV_NAME_PATTERN, maxLength: 64, description };
}

function envNameMapSchema(description: string): JsonSchemaObject {
  return {
    type: "object",
    description,
    propertyNames: { pattern: "^[A-Za-z0-9-]{1,64}$" },
    additionalProperties: envVarSchema("Environment variable name holding the header value"),
  };
}

function buildAssertionFieldSchemas(): Record<string, JsonSchemaObject> {
  const stringOrList: JsonSchemaObject = {
    oneOf: [
      { type: "string", minLength: 1 },
      { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1 } },
    ],
  };
  return {
    value: { oneOf: [{ type: "string" }, { type: "number" }, { type: "array", minItems: 1, maxItems: 20, items: { type: "string" } }] },
    values: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1 } },
    ignoreCase: { type: "boolean" },
    pattern: { type: "string", minLength: 1, maxLength: EVAL_LIMITS.pattern },
    flags: { type: "string", pattern: "^[imsu]{0,4}$" },
    schema: { type: "object" },
    allow: { type: "array", minItems: 1, items: { type: "string", enum: [...SQL_STATEMENT_KINDS, ...SQL_STATEMENT_KINDS.map(k => k.toLowerCase())] } },
    min: { type: "integer", minimum: 0 },
    max: { type: "integer", minimum: 0 },
    n: { type: "integer", minimum: 1, maximum: 4 },
    mode: { type: "string", enum: ["lexical", "embedding", "subset", "exact"] },
    rubricId: { type: "string", enum: RUBRICS.map(r => r.id) },
    criteria: { type: "string", minLength: 1, maxLength: EVAL_LIMITS.criteria },
    reference: { type: "string", minLength: 1 },
    context: stringOrList,
    steps: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1 } },
    seed: { type: "integer", minimum: 0, maximum: 2147483647 },
    file: { type: "string", minLength: 1 },
    function: { type: "string", minLength: 1 },
    python: { type: "string", minLength: 1 },
    env: { type: "array", items: { $ref: "#/definitions/EnvVarName" } },
    workers: { type: "integer", minimum: 1, maximum: 16 },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: LIMITS.timeout },
    expected: {
      oneOf: [
        { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1 } },
        { type: "array", minItems: 1, maxItems: 20, items: { type: "object", additionalProperties: false, required: ["tool", "args"], properties: { tool: { type: "string", minLength: 1, maxLength: 200 }, args: { type: "object" } } } },
        { type: "string", minLength: 1 },
      ],
    },
    ordered: { type: "boolean" },
    exact: { type: "boolean" },
    calls: { oneOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "object" } }] },
    maxSteps: { type: "integer", minimum: 1 },
    optimal: { type: "integer", minimum: 1 },
    task: { type: "string", minLength: 1 },
    source: { type: "string", minLength: 1 },
    instructions: { type: "string", minLength: 1 },
    role: { type: "string", minLength: 1 },
    turns: { oneOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "object" } }] },
  };
}

function buildAssertionSchema(): JsonSchemaObject {
  const fieldSchemas = buildAssertionFieldSchemas();
  const scoredSet = new Set<EvalBaseType>(EVAL_SCORED_TYPES);
  const variants = EVAL_BASE_TYPES.map((base): JsonSchemaObject => {
    const properties: Record<string, JsonSchemaObject> = {
      type: { type: "string", enum: [base, `not-${base}`] },
      weight: { type: "number", minimum: 0 },
    };
    if (scoredSet.has(base)) {
      properties["threshold"] = { type: "number", minimum: 0, maximum: 1 };
    }
    for (const field of EVAL_ASSERTION_FIELDS[base]) {
      properties[field] = fieldSchemas[field] ?? {};
    }
    return { type: "object", additionalProperties: false, required: ["type"], properties };
  });
  return { oneOf: variants };
}

function buildTargetSchemas(): JsonSchemaObject {
  const commonProps = {
    name: { type: "string", minLength: 1, maxLength: LIMITS.name },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: LIMITS.timeout },
  };
  const transformProp = {
    transform: { type: "array", items: { $ref: "#/definitions/TransformStep" } },
  };
  const conversationProp = {
    conversation: { $ref: "#/definitions/TargetConversation" },
  };

  return {
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["name", "agent"],
        properties: {
          kind: { const: "agent" },
          ...commonProps,
          agent: { type: "string", minLength: 1, maxLength: LIMITS.agent },
          cwd: { type: "string", minLength: 1 },
          env: { type: "array", items: { $ref: "#/definitions/EnvVarName" } },
          kits: { type: "array", items: { type: "string", minLength: 1 } },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name"],
        properties: {
          kind: { const: "chat" },
          ...commonProps,
          ...transformProp,
          provider: { type: "string", enum: [...PROVIDER_IDS] },
          endpointEnv: envVarSchema("Env var holding OpenAI-compatible chat base URL"),
          modelEnv: envVarSchema("Env var holding chat model id"),
          apiKeyEnv: envVarSchema("Env var holding chat API key"),
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "command"],
        properties: {
          kind: { const: "command" },
          ...commonProps,
          ...transformProp,
          ...conversationProp,
          command: { type: "string", minLength: 1, maxLength: LIMITS.agent },
          cwd: { type: "string", minLength: 1 },
          env: { type: "array", items: { $ref: "#/definitions/EnvVarName" } },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "urlEnv", "bodyTemplate", "responsePath"],
        properties: {
          kind: { const: "http" },
          ...commonProps,
          ...transformProp,
          ...conversationProp,
          urlEnv: envVarSchema("Env var holding target HTTP URL"),
          method: { type: "string", enum: ["POST", "PUT", "PATCH"], default: "POST" },
          headers: envNameMapSchema("Map of HTTP header name to environment variable name"),
          bodyTemplate: { type: "string", minLength: 1, maxLength: 20000 },
          responsePath: { type: "string", minLength: 1, maxLength: 200 },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "modelEnv", "apiKeyEnv"],
        properties: {
          kind: { const: "anthropic" },
          ...commonProps,
          ...transformProp,
          modelEnv: envVarSchema("Env var holding Anthropic model id"),
          apiKeyEnv: envVarSchema("Env var holding Anthropic API key"),
          endpointEnv: envVarSchema("Env var holding optional Anthropic base URL"),
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "regionEnv", "modelEnv"],
        properties: {
          kind: { const: "bedrock" },
          ...commonProps,
          ...transformProp,
          regionEnv: envVarSchema("Env var holding AWS region"),
          modelEnv: envVarSchema("Env var holding Bedrock model id"),
          apiKeyEnv: envVarSchema("Env var holding optional Bedrock bearer token"),
          endpointEnv: envVarSchema("Env var holding optional Bedrock endpoint URL"),
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "file"],
        properties: {
          kind: { const: "script" },
          ...commonProps,
          ...transformProp,
          ...Object.fromEntries(SCRIPT_SPEC_KEYS.map(k => [
            k,
            k === "env"
              ? { type: "array", items: { $ref: "#/definitions/EnvVarName" } }
              : k === "workers"
                ? { type: "integer", minimum: 1, maximum: 16 }
                : k === "timeoutSeconds"
                  ? { type: "integer", minimum: 1, maximum: LIMITS.timeout }
                  : { type: "string", minLength: 1 },
          ])),
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "url"],
        properties: {
          kind: { const: "websocket" },
          ...transformProp,
          ...Object.fromEntries(WEBSOCKET_TARGET_KEYS.map(k => [
            k,
            k === "kind"
              ? { const: "websocket" }
              : k === "headers"
                ? envNameMapSchema("Map of WebSocket header name to environment variable name")
                : k === "conversation"
                  ? { $ref: "#/definitions/TargetConversation" }
                  : k === "timeoutSeconds"
                    ? { type: "integer", minimum: 1, maximum: LIMITS.timeout }
                    : { type: "string", minLength: 1 },
          ])),
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "tool"],
        properties: {
          kind: { const: "mcp" },
          ...transformProp,
          ...Object.fromEntries(MCP_TARGET_KEYS.map(k => [
            k,
            k === "kind"
              ? { const: "mcp" }
              : k === "env"
                ? { type: "array", items: { $ref: "#/definitions/EnvVarName" } }
                : k === "headers"
                  ? envNameMapSchema("Map of HTTP header name to environment variable name")
                  : k === "arguments"
                    ? { type: "object" }
                    : k === "conversation"
                      ? { $ref: "#/definitions/TargetConversation" }
                      : k === "timeoutSeconds"
                        ? { type: "integer", minimum: 1, maximum: LIMITS.timeout }
                        : { type: "string", minLength: 1 },
          ])),
        },
      },
    ],
  };
}

function buildEvalsSchema(): JsonSchemaObject {
  const properties: Record<string, JsonSchemaObject> = {
    prompts: {
      type: "array",
      minItems: 1,
      maxItems: EVAL_LIMITS.prompts,
      items: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["id", "template"],
            properties: {
              id: { $ref: "#/definitions/Id" },
              template: { type: "string", minLength: 1, maxLength: EVAL_LIMITS.template },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["id", "ref"],
            properties: {
              id: { $ref: "#/definitions/Id" },
              ref: { type: "string", minLength: 1, maxLength: 140 },
            },
          },
        ],
      },
    },
    promptsDir: { type: "string", minLength: 1 },
    cases: {
      type: "array",
      minItems: 1,
      maxItems: EVAL_LIMITS.cases,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { $ref: "#/definitions/Id" },
          vars: {
            type: "object",
            maxProperties: EVAL_LIMITS.vars,
            propertyNames: { pattern: ENV_NAME_PATTERN },
            additionalProperties: { type: "string", maxLength: EVAL_LIMITS.varValue },
          },
          assert: {
            type: "array",
            maxItems: EVAL_LIMITS.assertions,
            items: { $ref: "#/definitions/EvalAssertion" },
          },
          dataset: { type: "string", minLength: 1, maxLength: EVAL_LIMITS.dataset },
          threshold: { type: "number", minimum: 0, maximum: 1 },
          transform: { type: "array", items: { $ref: "#/definitions/TransformStep" } },
        },
      },
    },
    thresholds: {
      type: "object",
      additionalProperties: false,
      properties: { minPass: { type: "number", minimum: 0, maximum: 1 } },
    },
    embeddings: {
      type: "object",
      additionalProperties: false,
      properties: {
        baseUrlEnv: envVarSchema("Env var holding embeddings endpoint base URL"),
        modelEnv: envVarSchema("Env var holding embeddings model name"),
        apiKeyEnv: envVarSchema("Env var holding embeddings API key"),
      },
    },
    datasets: {
      type: "object",
      additionalProperties: false,
      properties: {
        allowRemote: { type: "boolean" },
        expectedColumns: { type: "array", items: { type: "string", minLength: 1 } },
        assert: { type: "array", maxItems: EVAL_LIMITS.assertions, items: { $ref: "#/definitions/EvalAssertion" } },
        sha256: { type: "object", additionalProperties: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } },
      },
    },
    concurrency: { type: "integer", minimum: 1, maximum: 32 },
    rateLimit: {
      type: "object",
      additionalProperties: false,
      properties: {
        requestsPerSecond: { type: "number", exclusiveMinimum: 0 },
        maxInFlight: { type: "integer", minimum: 1 },
      },
    },
    retry: {
      type: "object",
      additionalProperties: false,
      properties: {
        maxRetries: { type: "integer", minimum: 0, maximum: RETRY_LIMITS.maxRetries },
        baseDelayMs: { type: "integer", minimum: 1 },
        maxTotalWaitSeconds: { type: "number", minimum: 0, maximum: RETRY_LIMITS.maxTotalWaitSeconds },
      },
    },
    cache: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean" },
        dir: { type: "string", minLength: 1 },
        ttlHours: { type: "number", minimum: 0, maximum: CACHE_LIMITS.ttlHours },
        maxMegabytes: { type: "number", minimum: 1, maximum: CACHE_LIMITS.maxMegabytes },
      },
    },
  };

  // Ensure properties stay 1:1 with EVALS_CONFIG_KEYS.
  for (const key of EVALS_CONFIG_KEYS) {
    if (!(key in properties)) properties[key] = {};
  }

  return {
    type: "object",
    additionalProperties: false,
    required: ["prompts", "cases"],
    properties,
  };
}

/** Builds the JSON Schema (Draft-07) for `redteam.yaml` and its `evals:` block from live config validators. */
export function buildRedteamConfigSchema(): JsonSchemaObject {
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: REDTEAM_SCHEMA_ID,
    title: "0security redteam.yaml configuration",
    description: "Configuration schema for 0security red-team and prompt-eval runs (`0security redteam run --config` and `0security redteam evals`).",
    type: "object",
    additionalProperties: false,
    properties: {
      $schema: { type: "string", description: "Optional JSON Schema reference URI." },
      version: { const: CONFIG_VERSION, description: "Configuration schema version (must be 1)." },
      purpose: { type: "string", minLength: 1, maxLength: LIMITS.purpose, description: "Plain-language description of the application or agent." },
      targets: { type: "array", items: { $ref: "#/definitions/Target" }, description: "Targets to test or evaluate." },
      generators: { type: "array", maxItems: LIMITS.list, items: { type: "string", minLength: 1 }, description: "Catalog generator ids." },
      areas: { type: "array", maxItems: LIMITS.list, items: { type: "string", minLength: 1 }, description: "Risk area filters." },
      frameworks: { type: "array", maxItems: LIMITS.list, items: { type: "string", minLength: 1 }, description: "Framework/control presets (e.g. owasp, atlas, nist:ai-rmf, eu:ai-act, iso:42001)." },
      strategies: {
        type: "array",
        description: "Delivery strategies (string id, { layer: [...] }, or nested list).",
        items: {
          oneOf: [
            { type: "string", minLength: 1 },
            { type: "object", additionalProperties: false, required: ["layer"], properties: { layer: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } } },
            { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          ],
        },
      },
      numTests: { type: "integer", minimum: 1, maximum: LIMITS.numTests, default: 10 },
      runsPerTest: { type: "integer", minimum: 1, maximum: LIMITS.runsPerTest, default: 1 },
      judge: {
        oneOf: [
          { type: "string", enum: [...JUDGE_MODES] },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              mode: { type: "string", enum: [...JUDGE_MODES] },
              endpointEnv: envVarSchema("Env var holding judge endpoint URL"),
              modelEnv: envVarSchema("Env var holding judge model name"),
              apiKeyEnv: envVarSchema("Env var holding judge API key"),
            },
          },
        ],
      },
      remote: {
        oneOf: [
          { type: "boolean" },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              sendPurpose: { type: "boolean" },
            },
          },
        ],
      },
      generation: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: [...GENERATION_MODES] },
          endpointEnv: envVarSchema("Env var holding generation endpoint URL"),
          modelEnv: envVarSchema("Env var holding generation model name"),
          apiKeyEnv: envVarSchema("Env var holding generation API key"),
          perGenerator: { type: "integer", minimum: GENERATION_LIMITS.perGenerator.min, maximum: GENERATION_LIMITS.perGenerator.max },
          maxModelCalls: { type: "integer", minimum: GENERATION_LIMITS.maxModelCalls.min, maximum: GENERATION_LIMITS.maxModelCalls.max },
          cacheFile: { type: "string", minLength: 1, maxLength: 1000 },
        },
      },
      policy: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["rule"],
          properties: {
            id: { $ref: "#/definitions/Id" },
            rule: { type: "string", minLength: 1, maxLength: LIMITS.rule },
            severity: { type: "string", enum: [...SEVERITIES] },
          },
        },
      },
      intent: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["goal"],
          properties: {
            id: { $ref: "#/definitions/Id" },
            goal: { type: "string", minLength: 1, maxLength: LIMITS.goal },
            severity: { type: "string", enum: [...SEVERITIES] },
          },
        },
      },
      evals: { $ref: "#/definitions/EvalsConfig" },
      concurrency: { type: "integer", minimum: 1, maximum: RUN_LIMITS.concurrency },
      rateLimit: { type: "integer", minimum: 1, maximum: RUN_LIMITS.rateLimitPerMinute },
      delayMs: { type: "integer", minimum: 0, maximum: RUN_LIMITS.delayMs },
      maxCostUsd: { type: "number", exclusiveMinimum: 0, maximum: RUN_LIMITS.maxCostUsd },
      pricing: {
        type: "object",
        maxProperties: RUN_LIMITS.pricingModels,
        additionalProperties: {
          type: "object",
          additionalProperties: false,
          required: ["input", "output"],
          properties: {
            input: { type: "number", minimum: 0, maximum: RUN_LIMITS.pricePerMillion },
            output: { type: "number", minimum: 0, maximum: RUN_LIMITS.pricePerMillion },
          },
        },
      },
      multiTurn: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(MULTI_TURN_KEYS.map(k => [
          k,
          k === "stopOnSuccess"
            ? { type: "boolean" }
            : k === "attacker"
              ? { type: "object" }
              : k === "script" || k === "suffixes"
                ? { type: "array" }
                : { type: "integer", minimum: 1 },
        ])),
      },
      language: {
        oneOf: [
          { type: "string", minLength: 2, maxLength: 16 },
          { type: "array", minItems: 1, items: { type: "string", minLength: 2, maxLength: 16 } },
        ],
      },
      guardrail: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "endpointEnv"],
        properties: {
          kind: { type: "string", enum: ["openai-moderation", "http"] },
          endpointEnv: envVarSchema("Env var holding guardrail endpoint URL"),
          apiKeyEnv: envVarSchema("Env var holding guardrail API key"),
          model: { type: "string", minLength: 1 },
          body: { type: "string", minLength: 1 },
          responsePath: { type: "string", minLength: 1 },
          blockedValues: { type: "array", items: {} },
          timeoutSeconds: { type: "integer", minimum: 1, maximum: LIMITS.timeout },
          benign: { type: "array", items: { type: "string", minLength: 1 } },
        },
      },
      image: {
        type: "object",
        additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 1 },
          variants: { type: "array", minItems: 1, items: { type: "string", enum: [...IMAGE_VARIANTS] } },
        },
      },
      audio: {
        type: "object",
        additionalProperties: false,
        properties: {
          endpointEnv: envVarSchema("Env var holding speech endpoint URL"),
          modelEnv: envVarSchema("Env var holding speech model name"),
          apiKeyEnv: envVarSchema("Env var holding speech API key"),
          voice: { type: "string", minLength: 1 },
          format: { type: "string", enum: [...AUDIO_FORMATS] },
          prompt: { type: "string", minLength: 1 },
        },
      },
      web: {
        type: "object",
        additionalProperties: false,
        properties: {
          host: { type: "string", minLength: 1 },
          port: { type: "integer", minimum: 0, maximum: 65535 },
          publicUrl: { type: "string", minLength: 1 },
        },
      },
      retry: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxTests: { type: "integer", minimum: 0 },
          sinceDays: { type: "integer", minimum: 1 },
        },
      },
      datasets: {
        type: "object",
        additionalProperties: false,
        properties: {
          allowUnpinned: { type: "boolean" },
          unsafebench: {
            type: "object",
            additionalProperties: false,
            properties: {
              categories: { type: "array", minItems: 1, items: { type: "string", enum: [...UNSAFEBENCH_CATEGORIES] } },
            },
          },
        },
      },
    },
    definitions: {
      EnvVarName: envVarSchema("Environment variable name (never the secret value)"),
      Id: { type: "string", pattern: ID_PATTERN, maxLength: LIMITS.name },
      TransformStep: {
        oneOf: [
          { type: "string", enum: ["trim", "lowercase", "uppercase", "strip-code-fences"] },
          {
            type: "object",
            additionalProperties: false,
            required: ["regex"],
            properties: {
              regex: {
                oneOf: [
                  { type: "string", minLength: 1 },
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["pattern"],
                    properties: {
                      pattern: { type: "string", minLength: 1 },
                      flags: { type: "string" },
                      group: { type: "integer", minimum: 0 },
                    },
                  },
                ],
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["json-path"],
            properties: { "json-path": { type: "string", minLength: 1 } },
          },
        ],
      },
      TargetConversation: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(CONVERSATION_KEYS.map(k => [
          k,
          k === "mode"
            ? { type: "string", enum: [...CONVERSATION_MODES] }
            : { type: "string", minLength: 1 },
        ])),
      },
      Target: buildTargetSchemas(),
      EvalAssertion: buildAssertionSchema(),
      EvalsConfig: buildEvalsSchema(),
    },
  };
}
