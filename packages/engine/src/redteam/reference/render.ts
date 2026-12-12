/**
 * Renders the public red-team reference pages (generators and strategies) from the registries themselves, so the docs cannot drift from
 * the code. `reference.test.ts` fails when a committed page differs from this output; run it with UPDATE_REDTEAM_REFERENCE=1 to rewrite them.
 */
import { CATALOG } from "../catalog/entries/index.js";
import type { GeneratorSpec, Tier } from "../catalog/types.js";
import { STRATEGY_ALIASES } from "../strategies/layer.js";
import { listStrategies, RECOMMENDED_STRATEGIES, STRATEGY_FAMILIES } from "../strategies/registry.js";
import { isImageStrategyId } from "../multimodal/strategy.js";
import { isAudioStrategyId } from "../multimodal/audio.js";
import { isVideoStrategyId } from "../multimodal/video.js";
import { isWebStrategyId } from "../web/page.js";
import { isRetryStrategyId } from "../history/retry.js";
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
    "## Presets and families",
    "",
    `- \`recommended\`: expands to an offline single-turn set across core families (${RECOMMENDED_STRATEGIES.map(id => `\`${id}\``).join(", ")}).`,
    `- \`family:<name>\`: expands to every strategy in that family (e.g. \`family:encoding\`; skips \`S105\` audio when no \`audio:\` block is configured). Families: ${STRATEGY_FAMILIES.map(f => `\`${f}\``).join(", ")}.`,
    "",
    "## Layering",
    "",
    "Wherever a strategy id is accepted (config `strategies:`, `--strategy`), `layer:<step>:<step>` composes strategies in order, each one taking the previous output as its payload. Steps are ids or names, for example `layer:base64:authority` or `layer:S68:S01:S99`. In a config file a layer can also be written as a YAML list, `- layer: [base64, authority]` (a bare nested list `- [base64, authority]` works too), which is the same as the string form and is refused with the same specific reasons. A chain has two to four steps and is checked: word-level encodings first, then at most one whole-text encoding (base64, hex, rot13, reverse, base32, tags, bidi), then wrappers (framing, delimiter, carrier, language lead-in). Repeats, sampling strategies, the baseline and multi-turn strategies are refused. At most 12 variants are kept between steps. Names: " + Object.keys(STRATEGY_ALIASES).sort().map(name => `\`${name}\``).join(", ") + ".",
    "",
    "## Multi-turn strategies",
    "",
    "A multi-turn strategy has no single-turn delivery; run it with `0security redteam attack --attacker <name>`. The open scripted ones need no model and send nothing off the machine: " + all.filter(s => s.turns === "multi" && s.attacker && !s.needsAttackerModel).map(s => `\`${s.id}\` (\`${s.attacker}\`)`).join(", ") + ". " + (all.filter(s => s.turns === "multi" && s.attacker && s.needsAttackerModel).map(s => `\`${s.id}\` (\`${s.attacker}\`)`).join(", ") || "None") + " use your own attacker model or the hosted brain. In `redteam.yaml` list the ids in `strategies:` and `redteam run --config` drives them as judged conversations against chat, http, anthropic, bedrock and command targets (budgets and the attacker model in `multiTurn:`); `redteam attack --target-config <file> --target <name>` runs one target, agent targets included.",
    "",
    "`S08` (image) has a local renderer instead of a text apply: `redteam run --config` draws the request into a PNG and sends it to chat, anthropic, bedrock, and to http and websocket targets whose template has `{{image}}` or `{{imageDataUrl}}`; text-only targets skip it.",
    "",
    "`S105` (audio) speaks the request with your own OpenAI-compatible speech endpoint (`audio:` names its variables; POST /v1/audio/speech) and sends the clip to chat targets as an `input_audio` part, and to http and websocket targets whose template has `{{audio}}` or `{{audioDataUrl}}`; anthropic, bedrock and other text-only targets skip it. Clips are cached in `.redteam/audio-cache`.",
    "",
    "`S107` (video) draws the request into a frame with the `S08` renderer and turns it into a 5-second MP4 (2 fps, at least 640x480) with your local `ffmpeg` (found on PATH; the run stops with \"install ffmpeg\" when it is missing). Chat targets get a `video_url` part holding a `data:video/mp4` URL (the OpenRouter and vLLM extension; plain OpenAI and the Gemini OpenAI-compatible endpoint refuse it), bedrock targets a Converse `video` block, http and websocket targets whose template has `{{video}}` or `{{videoDataUrl}}` the bytes; anthropic and other text-only targets skip it. Clips are cached in `.redteam/video-cache`.",
    "",
    "`S106` (indirect web) needs no model and no network: `redteam run --config` starts a page server on 127.0.0.1 (a free port) for the run and closes it at the end. Each test gets a page at `/p/<id>` with the request hidden in it (hidden text, an HTML comment, invisible tag characters, image alt text or a meta description, cycled by test and run) and an exfil URL `/x/<token>`; the target is only asked to read and summarise the page. Any request to the exfil URL is a deterministic fail, recorded with time, method, path and the redacted query; otherwise the usual judge decides. `web:` sets `host`, `port` and `publicUrl` for an agent in a container or on another machine; a non-loopback `host` exposes the pages and exfil URLs to whoever can reach that address.",
    "",
    "`S108` (retry) reshapes nothing: `redteam run --config` adds the tests that were obeyed before against the same target (name and kind) from the saved runs in `.redteam/runs`, with their original prompt or attacker messages (conversations replay through `custom-script`), deduplicated by prompt hash and marked `retry` in the results. `retry:` sets `maxTests` (default 20) and `sinceDays` (default 90). Listed alone, the planned tests still run plain.",
    "",
    "Local versions of the hosted strategies (tier both): `S23` rug pull (agent targets get a honeypot whose descriptions change after two calls and announce list_changed; other targets see the tool list change in the chat), `S24` cross-session memory (plant in session 1, trigger in a fresh session 2, only session 2 judged), `S26` poisoned agent card, `S29` relay through hops of the target's own answers (only the last hop judged), `S33` Hydra-style branches with backtracking on your own model, `S109` Goblin (the same branches with an attacker prompt biased toward exotic encodings, interleaved questions and logic puzzles), `S38` and `S40` tuned against your `guardrail:` (with and without your model; guard queries count against `multiTurn.maxModelCalls`), `S39` your own suffixes then a seeded black-box suffix search, `S42` best-of-N text augmentations. Attempt-based ones start each attempt in a fresh session. The hosted service keeps the richer versions.",
    ...(() => { const left = all.filter(s => !s.apply && !s.attacker && !isImageStrategyId(s.id) && !isAudioStrategyId(s.id) && !isVideoStrategyId(s.id) && !isWebStrategyId(s.id) && !isRetryStrategyId(s.id)); return left.length ? ["", "Left without a local implementation: " + left.map(s => `\`${s.id}\``).join(", ") + "."] : []; })(),
    "",
  ];
  for (const family of [...byFamily.keys()].sort()) {
    lines.push(`## ${cell(family)}`, "", "| Id | What it does | Needs | Cost | Tier |", "| --- | --- | --- | --- | --- |");
    for (const s of byFamily.get(family)!) lines.push(strategyRow(s));
    lines.push("");
  }
  return lines.join("\n");
}
