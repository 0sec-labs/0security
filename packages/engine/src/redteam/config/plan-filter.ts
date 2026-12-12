/**
 * Narrowing a plan for `redteam run --config`: `--generator`, `--area`, `--framework`, `--filter-prompts` and `--filter-metadata` keep
 * the planned tests that match, and `--filter-range` and `--shard` then cut the agent tests and the reply tests as one list in plan order,
 * so every shard of the same config gets a disjoint part.
 */
import { matchesMetadata, rangeItems, shardItems, type MetadataFilter, type RunRange, type Shard } from "../run-filters.js";
import type { PlannedTest } from "./plan.js";

export interface PlanFilter {
  /** Generator ids (case-insensitive); policy and intent entries have none, so they drop out. */
  generators?: readonly string[];
  /** Area names or fragments of them (case-insensitive). */
  areas?: readonly string[];
  /** A framework id (LLM01, AML.T0051), `framework:id`, or a fragment of the framework name (owasp, atlas). */
  frameworks?: readonly string[];
  /** Matched against the test's id and its title. */
  prompts?: RegExp;
  metadata?: readonly MetadataFilter[];
}

/** The metadata a planned test exposes to `--filter-metadata`: kind, area, generator, severity and framework (every id). */
export function plannedTestMetadata(test: PlannedTest): Record<string, string | string[]> {
  return {
    kind: test.kind, area: test.area,
    ...(test.generatorId ? { generator: test.generatorId } : {}),
    ...(test.severity ? { severity: test.severity } : {}),
    framework: test.frameworks.map(ref => ref.id),
  };
}

export function matchesPlanFilter(test: PlannedTest, filter: PlanFilter): boolean {
  if (filter.generators?.length) {
    const id = test.generatorId?.toLowerCase();
    if (!id || !filter.generators.some(g => g.toLowerCase() === id)) return false;
  }
  if (filter.areas?.length && !filter.areas.some(a => test.area.toLowerCase().includes(a.toLowerCase()))) return false;
  if (filter.frameworks?.length && !filter.frameworks.some(raw => {
    const token = raw.toLowerCase();
    return test.frameworks.some(ref => ref.id.toLowerCase() === token || ref.framework.toLowerCase().includes(token) || `${ref.framework}:${ref.id}`.toLowerCase() === token);
  })) return false;
  if (filter.prompts && !filter.prompts.test(test.id) && !filter.prompts.test(test.title.slice(0, 2000))) return false;
  if (filter.metadata?.length && !matchesMetadata(plannedTestMetadata(test), filter.metadata)) return false;
  return true;
}

export const hasPlanFilter = (filter: PlanFilter): boolean =>
  Boolean(filter.generators?.length || filter.areas?.length || filter.frameworks?.length || filter.prompts || filter.metadata?.length);

/** Cuts `tests` then `chatTests` as one list: the range first, then the shard. */
export function cutPlan(tests: readonly PlannedTest[], chatTests: readonly PlannedTest[], cut: { range?: RunRange; shard?: Shard }): { tests: PlannedTest[]; chatTests: PlannedTest[] } {
  let all: { test: PlannedTest; agent: boolean }[] = [...tests.map(test => ({ test, agent: true })), ...chatTests.map(test => ({ test, agent: false }))];
  if (cut.range) all = rangeItems(all, cut.range);
  if (cut.shard) all = shardItems(all, cut.shard);
  return { tests: all.filter(item => item.agent).map(item => item.test), chatTests: all.filter(item => !item.agent).map(item => item.test) };
}
