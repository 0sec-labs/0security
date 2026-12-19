import { createHash } from "node:crypto";
import { isIaCYamlPath, isReviewableIaCYaml, MAX_IAC_YAML_BYTES } from "@0/engine";
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, visit, type Document } from "yaml";
import { z } from "zod";
import { readPinnedCommitText } from "../scan-pinned-source.js";
import { UsageError } from "./output.js";

const CONTROL = /[\x00-\x1f\x7f\u2028\u2029]/;
const text = (max: number) => z.string().min(1).max(max).refine(value => !CONTROL.test(value) && value.trim().length > 0);
const dnsLabel = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const fieldStep = z.union([text(128).refine(key => key !== "<<"), z.strictObject({ name: dnsLabel })]);
const manifestCase = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/),
  field: z.array(fieldStep).min(1).max(8).superRefine((field, ctx) => {
    field.forEach((step, index) => {
      if (typeof step === "string") return;
      const key = field[index - 1];
      if (typeof key !== "string" || !["containers", "initContainers", "ephemeralContainers"].includes(key) || index === field.length - 1) {
        ctx.addIssue({ code: "custom", path: [index], message: "Select a named container between a container list and a field." });
      }
    });
  }),
  expected: z.boolean(),
  default: z.boolean().optional(),
});
const ruleSchema = z.strictObject({
  fingerprint: text(256),
  path: text(512).refine(path => isIaCYamlPath(path) && !/[\\:*?[\]{}]/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")),
  apiVersion: z.string().max(128).regex(/^[a-z0-9][a-z0-9./-]*$/),
  kind: z.string().max(63).regex(/^[A-Za-z][A-Za-z0-9]*$/),
  name: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/),
  namespace: dnsLabel.optional(),
  target: manifestCase,
  controls: z.array(manifestCase).min(1).max(16),
}).superRefine(({ target, controls }, ctx) => {
  const ids = new Set([target.id]);
  const fields = new Set([JSON.stringify(target.field)]);
  controls.forEach(({ id, field }, index) => {
    if (ids.has(id)) ctx.addIssue({ code: "custom", path: ["controls", index, "id"], message: "Duplicate case ID." });
    const key = JSON.stringify(field);
    if (fields.has(key)) ctx.addIssue({ code: "custom", path: ["controls", index, "field"], message: "Duplicate field." });
    ids.add(id);
    fields.add(key);
  });
});
const manifestChecksSchema = z.array(ruleSchema).max(64).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  rules.forEach(({ fingerprint, path }, index) => {
    const key = JSON.stringify([fingerprint, path]);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index], message: "Duplicate fingerprint and path." });
    seen.add(key);
  });
});

export type ManifestCheckRule = z.infer<typeof ruleSchema>;

export function parseManifestChecks(value: unknown): ManifestCheckRule[] {
  const result = manifestChecksSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issue.path.map(key => typeof key === "number" ? `[${key}]` : `.${String(key)}`).join("");
    const reason = issue.code === "unrecognized_keys" ? "Unknown property." : issue.message;
    throw new UsageError(`Invalid manifestChecks in fix policy. manifestChecks${path}: ${reason}`);
  }
  return result.data;
}

export type ManifestCheckReport = {
  targetId: string;
  controlCount: number;
  suiteDigest: string;
  baseCommit: string;
  candidateCommit: string;
  failingIds: string[];
} & (
  | { verdict: "INVALID"; reasons: ["INCOMPLETE"] | ["BASELINE_UNSUITABLE"] }
  | { verdict: "FAIL"; reasons: ["UNRESOLVED"] | ["REGRESSION"] | ["UNRESOLVED", "REGRESSION"] }
  | { verdict: "PASS"; reasons: ["CASES_PASSED"] }
);

type ManifestCase = z.infer<typeof manifestCase>;
const caseProjection = ({ id, field, expected, default: fallback }: ManifestCase) =>
  fallback === undefined ? [id, field, expected] : [id, field, expected, fallback];

function supportedDocument(doc: Document): boolean {
  if (doc.errors.length || doc.warnings.length || doc.directives?.yaml.version !== "1.2"
    || !isMap(doc.contents) || doc.has("AWSTemplateFormatVersion")) return false;

  let unsupported = false;
  visit(doc, {
    Node(_, node) {
      if (isAlias(node) || node.tag !== undefined) {
        unsupported = true;
        return visit.BREAK;
      }
    },
    Pair(_, { key }) {
      if (!isScalar(key) || typeof key.value !== "string" || key.value === "<<") {
        unsupported = true;
        return visit.BREAK;
      }
    },
  });
  return !unsupported;
}

function readField(spec: unknown, check: ManifestCase): boolean | undefined {
  let value = spec;
  for (const [index, key] of check.field.entries()) {
    if (typeof key === "string") {
      if (!isMap(value)) return;
      if (index === check.field.length - 1 && !value.has(key)) return check.default;
      value = value.get(key, true);
    } else {
      if (!isSeq(value)) return;
      const matches = value.items.filter(item => isMap(item) && item.get("name") === key.name);
      if (matches.length !== 1) return;
      value = matches[0];
    }
  }
  return isScalar(value) && typeof value.value === "boolean" ? value.value : undefined;
}

function observations(content: string | undefined, rule: ManifestCheckRule): boolean[] | undefined {
  if (content === undefined || !isReviewableIaCYaml(content)) return;
  const docs = parseAllDocuments(content, { schema: "core", strict: true, merge: false, uniqueKeys: true });
  if (!docs.every(supportedDocument)) return;
  const matches = docs.filter(doc => {
    const metadata = doc.get("metadata", true);
    return isMap(metadata) && doc.get("apiVersion") === rule.apiVersion && doc.get("kind") === rule.kind
      && metadata.get("name") === rule.name && metadata.has("namespace") === (rule.namespace !== undefined)
      && metadata.get("namespace") === rule.namespace;
  });
  if (matches.length !== 1) return;
  const spec = matches[0]!.get("spec", true);
  const values: boolean[] = [];
  for (const check of [rule.target, ...rule.controls]) {
    const value = readField(spec, check);
    if (value === undefined) return;
    values.push(value);
  }
  return values;
}

export async function compareManifestCheck(
  repo: string, rule: ManifestCheckRule, baseCommit: string, candidateCommit: string,
): Promise<ManifestCheckReport> {
  const { fingerprint, path, apiVersion, kind, name, namespace, target, controls } = rule;
  const projection = [fingerprint, path, apiVersion, kind, name, namespace ?? null, caseProjection(target), controls.map(caseProjection)];
  const common = { targetId: target.id, controlCount: controls.length, baseCommit, candidateCommit,
    suiteDigest: createHash("sha256").update(JSON.stringify(projection)).digest("hex") };
  const incomplete: ManifestCheckReport = { ...common, verdict: "INVALID", reasons: ["INCOMPLETE"], failingIds: [] };
  let before: boolean[] | undefined;
  let after: boolean[] | undefined;
  try {
    const [baseFiles, candidateFiles] = await Promise.allSettled([baseCommit, candidateCommit].map(revision =>
      readPinnedCommitText(repo, revision, [path], MAX_IAC_YAML_BYTES)));
    if (baseFiles.status !== "fulfilled" || candidateFiles.status !== "fulfilled") return incomplete;
    before = observations(baseFiles.value.get(path), rule);
    after = observations(candidateFiles.value.get(path), rule);
  } catch {
    return incomplete;
  }
  if (!before || !after) return incomplete;

  const unsuitable = controls.filter((item, index) => before[index + 1] !== item.expected).map(item => item.id);
  if (before[0] === target.expected) unsuitable.unshift(target.id);
  if (unsuitable.length) return { ...common, verdict: "INVALID", reasons: ["BASELINE_UNSUITABLE"], failingIds: unsuitable };

  const regressions = controls.filter((item, index) => after[index + 1] !== item.expected).map(item => item.id);
  const unresolved = after[0] !== target.expected;
  if (unresolved || regressions.length) return {
    ...common, verdict: "FAIL",
    reasons: unresolved ? (regressions.length ? ["UNRESOLVED", "REGRESSION"] : ["UNRESOLVED"]) : ["REGRESSION"],
    failingIds: unresolved ? [target.id, ...regressions] : regressions,
  };
  return { ...common, verdict: "PASS", reasons: ["CASES_PASSED"], failingIds: [] };
}
