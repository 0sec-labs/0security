/**
 * The central policy document: validated data, never instructions. Nothing in it is shown to a model as
 * guidance except `fixPolicy`, which goes through the same escaped fix-policy path as a local fix policy.
 * Every object is strict: a key this client does not know is a refusal (fail closed), not a silent drop.
 */
import { z } from "zod";

export const POLICY_SCHEMA_VERSION = 1;
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

const MAX_LIST = 200;
const text = (max: number) => z.string().min(1).max(max).refine(value => !/[\u0000-\u001f\u007f]/.test(value), "control characters are not allowed");
/** A name or glob pattern (`*` and `?`): model ids, skill ids, repository names, hosts. */
const pattern = text(200).regex(/^[A-Za-z0-9._:/*?@-]+$/, "letters, digits and . _ : / * ? @ - only");
const patterns = z.array(pattern).max(MAX_LIST);
const usd = z.number().positive().max(100_000);

export const RulesSchema = z.object({
  /** Models a run may use. `default` is used when the run names none. */
  models: z.object({ allowed: patterns.optional(), default: pattern.optional() }).strict().optional(),
  /** Which credentials a run may use: provider ids, and whether keys saved on the machine count or only the environment. */
  keySources: z.object({ providers: z.array(text(64).regex(/^[a-z0-9._-]+$/)).max(50).optional(), storedCredentials: z.boolean().optional() }).strict().optional(),
  /** Skill ids and `pack/*` patterns a run may use. */
  skills: z.object({ allowed: patterns.optional() }).strict().optional(),
  budgets: z.object({ maxScanUsd: usd.optional(), defaultScanUsd: usd.optional(), maxFixUsd: usd.optional(), maxTimeoutSeconds: z.number().int().positive().max(604_800).optional() }).strict().optional(),
  agent: z.object({
    network: z.enum(["none", "allowlist", "any"]).optional(),
    networkHosts: patterns.optional(),
    exploitationAllowed: z.boolean().optional(),
    approvalRequired: z.boolean().optional(),
    killSwitch: z.boolean().optional(),
    killSwitchMessage: text(300).optional(),
  }).strict().optional(),
  /** `failOn` is the least strict level a run may use: a run may fail at this severity or a lower one, never a higher one. */
  severity: z.object({ failOn: z.enum(SEVERITIES).optional() }).strict().optional(),
  suppression: z.object({ allowRepoIgnores: z.boolean().optional(), allowScopeSuppress: z.boolean().optional() }).strict().optional(),
  fixPolicy: z.object({
    approvedLibraries: z.array(z.union([text(200), z.object({ name: text(200), purpose: text(300).optional(), preferredVersion: text(100).optional(), notes: text(300).optional() }).strict()])).max(100).optional(),
    forbiddenPatterns: z.array(z.union([text(300), z.object({ pattern: text(300), reason: text(300).optional(), alternative: text(300).optional() }).strict()])).max(100).optional(),
    rules: z.array(text(300)).max(100).optional(),
    notes: z.string().max(1000).optional(),
  }).strict().optional(),
}).strict();
export type PolicyRules = z.infer<typeof RulesSchema>;

export const ScopeSchema = z.object({
  name: text(100),
  /** A scope applies when every list it names matches: any listed business unit, and any listed repository pattern (`owner/name`). */
  match: z.object({ businessUnits: z.array(text(100)).min(1).max(MAX_LIST).optional(), repos: patterns.min(1).optional() }).strict()
    .refine(match => match.businessUnits !== undefined || match.repos !== undefined, "a scope must name businessUnits or repos"),
  rules: RulesSchema,
}).strict();
export type PolicyScope = z.infer<typeof ScopeSchema>;

export const PolicyDocumentSchema = z.object({
  schemaVersion: z.literal(POLICY_SCHEMA_VERSION),
  org: text(100).optional(),
  /** What a run does when its repository cannot be determined (no CI variable, no recognisable git remote): `defaults` applies only `defaults` (scoped restrictions are skipped), `deny` stops the run. Recommended: `deny` for regulated setups. */
  unknownRepository: z.enum(["defaults", "deny"]).default("defaults"),
  /** Applies to every run covered by the policy. */
  defaults: RulesSchema.default({}),
  /** Applied in order after `defaults`; for the same key a later scope replaces an earlier value. */
  scopes: z.array(ScopeSchema).max(1000).default([]),
}).strict();
export type PolicyDocument = z.infer<typeof PolicyDocumentSchema>;

export class PolicyDocumentError extends Error {}

export function parsePolicyDocument(json: string): PolicyDocument {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new PolicyDocumentError("The central policy is not valid JSON."); }
  const result = PolicyDocumentSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new PolicyDocumentError(`The central policy is not valid: ${issue ? `${issue.path.join(".") || "document"}: ${issue.message}` : "unknown problem"}.`);
  }
  return result.data;
}
