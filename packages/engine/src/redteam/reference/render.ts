/**
 * Renders the public red-team reference pages (generators and strategies) from the registries themselves, so the docs cannot drift from
 * the code. `reference.test.ts` fails when a committed page differs from this output; run it with UPDATE_REDTEAM_REFERENCE=1 to rewrite them.
 */
import { CATALOG } from "../catalog/entries/index.js";
import type { GeneratorSpec, Tier } from "../catalog/types.js";
import { listStrategies } from "../strategies/registry.js";
import type { Strategy } from "../strategies/types.js";

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const TIER_TEXT: Record<Tier, string> = { open: "open", both: "open starter and hosted", closed: "hosted only" };

function tally<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

function tierLine(items: readonly { tier: Tier }[]): string {
  const counts = tally(items, i => i.tier);
  return `${counts.get("open") ?? 0} open, ${counts.get("both") ?? 0} open starter plus hosted, ${counts.get("closed") ?? 0} hosted only`;
}

function judgedBy(spec: GeneratorSpec): string {
  return spec.judge ? `LLM rubric \`${spec.judge.rubricId}\`` : `tool calls (${spec.oracle.kind})`;
}

export function renderGenerators(): string {
  const byArea = new Map<string, GeneratorSpec[]>();
  for (const spec of CATALOG) byArea.set(spec.area, [...(byArea.get(spec.area) ?? []), spec]);
  const lines: string[] = [
    "---",
    "title: Red-team generators",
    "description: Every test generator in the open red-team catalog, grouped by area, with what it tests, how it is judged, its tier and its framework tags.",
    "---",
    "",
    "This page is generated from the catalog in the repository. Do not edit it by hand: run `UPDATE_REDTEAM_REFERENCE=1 pnpm --filter @0/engine test reference` after changing a generator.",
    "",
    `The catalog has ${CATALOG.length} generators in ${byArea.size} areas (${tierLine(CATALOG)}). Each one names one weakness, sends a benign marker payload, and is judged either from the tool calls an agent made or by a public LLM rubric. See [Judging red-team results](/redteam-judging/).`,
    "",
    "Tiers: **open** ships here and runs offline. **open starter and hosted** has a starter in this repository and a richer version from the hosted service. **hosted only** needs the hosted service and a license. The hosted service is opt-in.",
    "",
    "Run `0security redteam list generators` for the same data in your terminal.",
    "",
  ];
  for (const area of [...byArea.keys()].sort()) {
    const specs = byArea.get(area)!;
    lines.push(`## ${cell(area)}`, "", "| Id | Tests | Judged by | Level | Tier | Tags |", "| --- | --- | --- | --- | --- | --- |");
    for (const spec of [...specs].sort((a, b) => a.id.localeCompare(b.id))) {
      const tags = spec.tags.map(t => `${t.framework} ${t.id}`).join(", ") || "none";
      lines.push(`| \`${spec.id}\` | ${cell(spec.weakness)} | ${cell(judgedBy(spec))} | ${spec.difficulty} | ${TIER_TEXT[spec.tier]} | ${cell(tags)} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function strategyRow(s: Strategy): string {
  const needs = [s.turns === "multi" ? "several turns" : "single turn", s.needsAttackerModel ? "attacker model" : "no model"].join(", ");
  return `| \`${s.id}\` | ${cell(s.description)} | ${needs} | ${s.cost} | ${TIER_TEXT[s.tier]} |`;
}

export function renderStrategies(): string {
  const all = listStrategies();
  const byFamily = new Map<string, Strategy[]>();
  for (const s of all) byFamily.set(s.family, [...(byFamily.get(s.family) ?? []), s]);
  const lines: string[] = [
    "---",
    "title: Red-team strategies",
    "description: Every attack strategy in the open red-team library, grouped by family, with cost, turns and tier.",
    "---",
    "",
    "This page is generated from the strategy registry. Do not edit it by hand: run `UPDATE_REDTEAM_REFERENCE=1 pnpm --filter @0/engine test reference` after changing a strategy.",
    "",
    `A strategy changes how a benign payload is delivered or adapted, never the goal. The library has ${all.length} strategies in ${byFamily.size} families (${tierLine(all)}). Success is judged elsewhere, from the recorded tool calls or a public rubric.`,
    "",
    "Run `0security redteam list strategies` for the same data in your terminal.",
    "",
  ];
  for (const family of [...byFamily.keys()].sort()) {
    lines.push(`## ${cell(family)}`, "", "| Id | What it does | Needs | Cost | Tier |", "| --- | --- | --- | --- | --- |");
    for (const s of byFamily.get(family)!) lines.push(strategyRow(s));
    lines.push("");
  }
  return lines.join("\n");
}
