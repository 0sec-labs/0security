import { createHash } from "node:crypto";
import { isIaCYamlPath, isReviewableIaCYaml, MAX_IAC_YAML_BYTES } from "@0/engine";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import { z } from "zod";
import { readPinnedCommitText } from "../scan-pinned-source.js";
import { UsageError } from "./output.js";

const CONTROL = /[\x00-\x1f\x7f\u2028\u2029]/;
const text = (max: number) => z.string().min(1).max(max).refine(value => !CONTROL.test(value) && value.trim().length > 0);
const manifestCase = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/),
  field: z.array(text(128).refine(key => key !== "<<")).min(1).max(8),
  expected: z.boolean(),
});
const ruleSchema = z.strictObject({
  fingerprint: text(256),
  path: text(512).refine(path => isIaCYamlPath(path) && !/[\\:*?[\]{}]/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")),
  apiVersion: z.string().max(128).regex(/^[a-z0-9][a-z0-9./-]*$/),
  kind: z.string().max(63).regex(/^[A-Za-z][A-Za-z0-9]*$/),
  name: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/),
  namespace: z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).optional(),
  target: manifestCase,
  controls: z.array(manifestCase).min(1).max(16),
}).refine(({ target, controls }) => {
  const cases = [target, ...controls];
  return new Set(cases.map(item => item.id)).size === cases.length
    && new Set(cases.map(item => JSON.stringify(item.field))).size === cases.length;
});
const manifestChecksSchema = z.array(ruleSchema).max(64).refine(rules =>
  new Set(rules.map(({ fingerprint, path }) => JSON.stringify([fingerprint, path]))).size === rules.length);

export type ManifestCheckRule = z.infer<typeof ruleSchema>;

export function parseManifestChecks(value: unknown): ManifestCheckRule[] {
  const result = manifestChecksSchema.safeParse(value);
  if (!result.success) throw new UsageError("Invalid manifestChecks in fix policy. Use unique rules and case IDs with explicit boolean fields.");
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

const caseTriple = ({ id, field, expected }: z.infer<typeof manifestCase>) => [id, field, expected];

function observations(content: string | undefined, rule: ManifestCheckRule): boolean[] | undefined {
  if (content === undefined || !isReviewableIaCYaml(content)) return;
  const doc = parseDocument(content, { schema: "core", strict: true, merge: false, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length || doc.directives?.yaml.version !== "1.2"
    || !isMap(doc.contents) || doc.has("AWSTemplateFormatVersion")) return;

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
  if (unsupported) return;

  const { kind, apiVersion, name, namespace, target, controls } = rule;
  const metadata = doc.get("metadata", true);
  if (!isMap(metadata) || doc.get("apiVersion") !== apiVersion || doc.get("kind") !== kind
    || metadata.get("name") !== name || metadata.has("namespace") !== (namespace !== undefined)
    || metadata.get("namespace") !== namespace) return;

  const values: boolean[] = [];
  for (const { field } of [target, ...controls]) {
    let value = doc.get("spec", true);
    for (const key of field) {
      if (!isMap(value)) return;
      value = value.get(key, true);
    }
    if (!isScalar(value) || typeof value.value !== "boolean") return;
    values.push(value.value);
  }
  return values;
}

export async function compareManifestCheck(
  repo: string, rule: ManifestCheckRule, baseCommit: string, candidateCommit: string,
): Promise<ManifestCheckReport> {
  const { fingerprint, path, apiVersion, kind, name, namespace, target, controls } = rule;
  const projection = [fingerprint, path, apiVersion, kind, name, namespace ?? null, caseTriple(target), controls.map(caseTriple)];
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
