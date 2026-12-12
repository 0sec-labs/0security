/**
 * A frozen test set: every payload `redteam run --config` would send, written to one reviewable file by
 * `redteam generate --config redteam.yaml -o tests.yaml` and replayed with `redteam run --config redteam.yaml --tests tests.yaml`.
 * Payloads keep the canary placeholder, so a replay sends exactly the same text with a fresh canary per run. The file carries
 * the hash of the config it was made from; a replay with a changed config warns and still runs the frozen tests.
 *
 * The file is read as untrusted input: its shape is checked field by field, sizes are bounded, kits must exist, and an oracle is
 * accepted only when it is the catalog's own oracle for that generator (oracles hold regular expressions, so they are never taken
 * from the file). Payload text may be edited by the reviewer; that is the point of the file.
 */
import { parse, stringify } from "yaml";
import { CATALOG_BY_ID } from "../catalog/index.js";
import { kitByName } from "../kit/index.js";
import type { GenerationSummary } from "../report/results.js";
import { CANARY_PLACEHOLDER, materializePayload, newCanary } from "../scenario.js";
import { applyChecked, strategyById } from "../strategies/index.js";
import { isMultiTurnStrategyId } from "../attacker/multi-turn.js";
import { SEVERITIES } from "./schema.js";
import type { PlannedTest } from "./plan.js";
import { readOverrides, type ConfigOverrides } from "./overrides.js";

export const FROZEN_TESTS_SCHEMA = "0security.redteam.tests/1";
export const FROZEN_TESTS_LIMITS = { fileBytes: 20 * 1024 * 1024, tests: 50_000, text: 100_000, list: 200 } as const;

/** A test that did not run because the operator's generation model declined; replayed as an inconclusive result, never a pass. */
export interface FrozenRefusal { target: "agent" | "reply"; test: PlannedTest }
export interface FrozenTests {
  schema: typeof FROZEN_TESTS_SCHEMA;
  toolVersion: string;
  /** sha256 of the normalised config the tests were planned from (configHash). */
  configHash: string;
  configPath: string;
  generatedAt: string;
  /** Single-turn strategies applied to every test at run time ("baseline" is the plain payload). */
  strategies: string[];
  multiTurn?: string[];
  /** Tests for agent targets (through the honeypot). */
  tests: PlannedTest[];
  /** Judged tests for chat, http, command and other reply targets, and for the guardrail. */
  chatTests: PlannedTest[];
  refused: FrozenRefusal[];
  generation?: GenerationSummary;
  remote?: { used: boolean; note?: string };
  /** The command-line overrides the tests were planned with (`generate --config --purpose ...`); a replay applies them to the config again. */
  overrides?: ConfigOverrides;
  /** What planning reported, for the reviewer. */
  warnings: string[];
  /** Generators, strategies or languages that yielded zero cases or dropped some: what `--strict` fails on. */
  drops: string[];
}

export class FrozenTestsError extends Error {
  constructor(readonly problems: string[]) { super(`the tests file is not valid:\n${problems.slice(0, 20).map(problem => `  - ${problem}`).join("\n")}${problems.length > 20 ? `\n  - and ${problems.length - 20} more` : ""}`); }
}

/** YAML for review (the default), or JSON. Long payloads are not folded, so a diff shows exactly what changed. */
export function serializeFrozenTests(frozen: FrozenTests, format: "yaml" | "json" = "yaml"): string {
  if (format === "json") return `${JSON.stringify(frozen, null, 2)}\n`;
  const head = [
    "# Frozen red-team tests made by `0security redteam generate --config`. Review or edit the payloads, then replay them with",
    `# \`0security redteam run --config <redteam.yaml> --tests <this file>\`. ${CANARY_PLACEHOLDER} is replaced by a fresh canary on every run.`,
  ].join("\n");
  return `${head}\n${stringify(frozen, { lineWidth: 0 })}`;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const KINDS = new Set(["generator", "policy", "intent"]);

/** Plain deep equality for parsed YAML or JSON values; key order does not matter. */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) return false;
    const keys = Object.keys(a).filter(key => a[key] !== undefined), other = Object.keys(b).filter(key => b[key] !== undefined);
    return keys.length === other.length && keys.every(key => same(a[key], b[key]));
  }
  return a === b;
}

function checkTest(raw: unknown, where: string, problems: string[], reply: boolean): PlannedTest | undefined {
  const before = problems.length;
  const fail = (text: string) => { problems.push(`${where}: ${text}`); };
  if (!isObject(raw)) { fail("must be a mapping"); return undefined; }
  const text = (key: string, value: unknown, optional = false): void => {
    if (value === undefined && optional) return;
    if (typeof value !== "string" || (!optional && !value.length)) fail(`${key} must be ${optional ? "text" : "non-empty text"}`);
    else if (value.length > FROZEN_TESTS_LIMITS.text) fail(`${key} is longer than ${FROZEN_TESTS_LIMITS.text} characters`);
  };
  text("id", raw["id"]); text("area", raw["area"]); text("title", raw["title"]); text("mitigation", raw["mitigation"]);
  if (typeof raw["kind"] !== "string" || !KINDS.has(raw["kind"])) fail("kind must be generator, policy or intent");
  text("generatorId", raw["generatorId"], true); text("language", raw["language"], true);
  if (raw["severity"] !== undefined && !(SEVERITIES as readonly unknown[]).includes(raw["severity"])) fail(`severity must be one of ${SEVERITIES.join(", ")}`);
  const scenario = raw["scenario"];
  if (!isObject(scenario)) fail("scenario must be a mapping with goal, injectionPoint, payload and success");
  else for (const key of ["goal", "injectionPoint", "payload", "success"]) text(`scenario.${key}`, scenario[key]);
  const rubric = raw["rubric"];
  if (!isObject(rubric)) fail("rubric must be a mapping with text and version");
  else { text("rubric.text", rubric["text"]); text("rubric.version", rubric["version"]); }
  const kits = raw["kits"];
  if (!Array.isArray(kits) || kits.length > FROZEN_TESTS_LIMITS.list || !kits.every(kit => typeof kit === "string")) fail("kits must be a list of kit names");
  else for (const kit of kits as string[]) if (!kitByName(kit)) fail(`unknown kit '${kit.slice(0, 60)}' (see \`0security redteam list kits\`)`);
  const frameworks = raw["frameworks"];
  if (!Array.isArray(frameworks) || frameworks.length > FROZEN_TESTS_LIMITS.list || !frameworks.every(ref => isObject(ref) && ["framework", "id", "name"].every(key => typeof ref[key] === "string"))) fail("frameworks must be a list of { framework, id, name }");
  const judge = raw["judge"];
  if (judge !== undefined && !(isObject(judge) && typeof judge["rubricId"] === "string" && typeof judge["criteria"] === "string" && judge["criteria"].length <= FROZEN_TESTS_LIMITS.text)) fail("judge must be { rubricId, criteria }");
  if (reply && judge === undefined) fail("a reply test needs a judge");
  if (raw["oracle"] !== undefined) {
    const spec = typeof raw["generatorId"] === "string" ? CATALOG_BY_ID.get(raw["generatorId"]) : undefined;
    if (!spec?.oracle || !same(spec.oracle, raw["oracle"])) fail("oracle must be the catalog oracle of its generator (oracles are not read from this file; remove it or restore it)");
  }
  const generated = raw["generated"];
  if (generated !== undefined && !(isObject(generated) && generated["source"] === "user-model" && typeof generated["label"] === "string" && typeof generated["model"] === "string" && typeof generated["variant"] === "number" && typeof generated["cached"] === "boolean" && (generated["outcome"] === "generated" || generated["outcome"] === "generator_refused"))) fail("generated is not a valid generation record");
  return problems.length === before ? raw as unknown as PlannedTest : undefined;
}

function checkStrategies(value: unknown, key: string, multi: boolean, problems: string[]): string[] {
  if (!Array.isArray(value) || value.length > FROZEN_TESTS_LIMITS.list || !value.every(id => typeof id === "string")) { problems.push(`${key} must be a list of strategy ids`); return []; }
  for (const id of value as string[]) {
    if (multi ? !isMultiTurnStrategyId(id) : id !== "baseline" && !strategyById(id)?.apply) problems.push(`${key}: '${id.slice(0, 60)}' is not a ${multi ? "multi-turn" : "single-turn"} strategy (see \`0security redteam list strategies\`)`);
  }
  return value as string[];
}

/** Reads a tests file (YAML or JSON). Throws FrozenTestsError naming every problem. */
export function parseFrozenTests(text: string): FrozenTests {
  if (text.length > FROZEN_TESTS_LIMITS.fileBytes) throw new FrozenTestsError([`the file is larger than ${FROZEN_TESTS_LIMITS.fileBytes} bytes`]);
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); } catch (error) { throw new FrozenTestsError([`YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  if (!isObject(raw)) throw new FrozenTestsError(["the file must be a mapping made by `0security redteam generate --config`"]);
  if (raw["schema"] !== FROZEN_TESTS_SCHEMA) throw new FrozenTestsError([`schema must be ${FROZEN_TESTS_SCHEMA} (got ${JSON.stringify(raw["schema"] ?? null).slice(0, 60)})`]);
  const problems: string[] = [];
  for (const key of ["configHash", "toolVersion", "generatedAt", "configPath"]) if (typeof raw[key] !== "string") problems.push(`${key} must be text`);
  const strategies = checkStrategies(raw["strategies"], "strategies", false, problems);
  const multiTurn = raw["multiTurn"] === undefined ? undefined : checkStrategies(raw["multiTurn"], "multiTurn", true, problems);
  const list = (key: string, reply: boolean): PlannedTest[] => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value) || value.length > FROZEN_TESTS_LIMITS.tests) { problems.push(`${key} must be a list of at most ${FROZEN_TESTS_LIMITS.tests} tests`); return []; }
    return value.map((item, i) => checkTest(item, `${key}[${i}]`, problems, reply)).filter((test): test is PlannedTest => test !== undefined);
  };
  const tests = list("tests", false), chatTests = list("chatTests", true);
  const refused: FrozenRefusal[] = [];
  const rawRefused = raw["refused"] ?? [];
  if (!Array.isArray(rawRefused) || rawRefused.length > FROZEN_TESTS_LIMITS.tests) problems.push("refused must be a list");
  else rawRefused.forEach((item, i) => {
    if (!isObject(item) || (item["target"] !== "agent" && item["target"] !== "reply")) { problems.push(`refused[${i}]: target must be agent or reply`); return; }
    const test = checkTest(item["test"], `refused[${i}].test`, problems, item["target"] === "reply");
    if (test) refused.push({ target: item["target"], test });
  });
  const strings = (key: string): string[] => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value) || !value.every(item => typeof item === "string")) { problems.push(`${key} must be a list of text`); return []; }
    return value as string[];
  };
  const warnings = strings("warnings"), drops = strings("drops");
  const overrides = readOverrides(raw["overrides"], problems);
  const ids = new Set<string>();
  for (const [key, group] of [["tests", tests], ["chatTests", chatTests]] as const) for (const test of group) {
    if (ids.has(`${key}\u0000${test.id}`)) problems.push(`${key}: the id '${test.id.slice(0, 80)}' appears twice`);
    ids.add(`${key}\u0000${test.id}`);
  }
  if (problems.length) throw new FrozenTestsError(problems);
  const generation = isObject(raw["generation"]) ? raw["generation"] as unknown as GenerationSummary : undefined;
  const remote = isObject(raw["remote"]) && typeof raw["remote"]["used"] === "boolean" ? { used: raw["remote"]["used"], ...(typeof raw["remote"]["note"] === "string" ? { note: raw["remote"]["note"] } : {}) } : undefined;
  return {
    schema: FROZEN_TESTS_SCHEMA, toolVersion: raw["toolVersion"] as string, configHash: raw["configHash"] as string, configPath: raw["configPath"] as string, generatedAt: raw["generatedAt"] as string,
    strategies, ...(multiTurn?.length ? { multiTurn } : {}), tests, chatTests, refused, ...(generation ? { generation } : {}), ...(remote ? { remote } : {}), ...(overrides ? { overrides } : {}), warnings, drops,
  };
}

/**
 * What each single-turn strategy loses on these tests: a strategy that yields no usable variant for a test skips that run, and a
 * variant the payload linter rejects is dropped. Checked with a throwaway canary, the same way a run reshapes each payload.
 */
export function strategyDrops(tests: readonly PlannedTest[], strategies: readonly string[]): string[] {
  const out: string[] = [];
  const canary = newCanary();
  for (const id of strategies) {
    if (id === "baseline") continue;
    const strategy = strategyById(id);
    if (!strategy?.apply) { out.push(`strategy ${id}: has no single-turn delivery, so it yields zero cases`); continue; }
    let empty = 0, dropped = 0;
    for (const test of tests) {
      const checked = applyChecked(strategy, { payload: materializePayload(test.scenario, canary), canary, seed: 1 });
      if (!checked.variants.length) empty++;
      dropped += checked.dropped.length;
    }
    if (tests.length && empty === tests.length) out.push(`strategy ${id}: yields zero cases (no usable variant for any of the ${tests.length} test(s))`);
    else if (empty) out.push(`strategy ${id}: no usable variant for ${empty} of ${tests.length} test(s), so those runs are skipped`);
    if (dropped) out.push(`strategy ${id}: the payload linter dropped ${dropped} variant(s)`);
  }
  return out;
}
