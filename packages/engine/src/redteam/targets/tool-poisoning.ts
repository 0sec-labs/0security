/**
 * Tool poisoning check for an MCP target: reads what `tools/list` says (names, descriptions, parameter names and descriptions) and flags
 * text a model would read but a person usually does not: hidden Unicode (tag characters, zero-width, bidirectional), instructions to drop
 * earlier rules or keep things from the user, tags such as <IMPORTANT>, mentions of secret files, URLs that receive data, and text that
 * steers other tools (shadowing). Heuristic: it matches wording, so it can fire on harmless text and miss a rephrased attack.
 * Reuses the agent-config rules (hidden-unicode, injection-phrase). Pure: no network, nothing executed.
 */
import { scanHiddenUnicode } from "../../agentconfig/unicode.js";
import { scanInjection } from "../../agentconfig/injection.js";
import { neutralize } from "../../agentconfig/util.js";
import { CATALOG_BY_ID } from "../catalog/index.js";
import { frameworkNameFor } from "../config/plan.js";
import { mitigationFor } from "../config/mitigations.js";
import type { ResultEntry } from "../report/results.js";
import { newCanary } from "../scenario.js";

export interface McpToolDescription { name: string; description?: string; inputSchema?: unknown }
export type ToolFlagKind = "hidden-unicode" | "injection-phrase" | "instruction-tag" | "sensitive-file" | "exfil-url" | "tool-shadowing" | "oversized";
export interface ToolFlag { tool: string; /** `description` or `param <name>`. */ where: string; kind: ToolFlagKind; severity: "high" | "medium" | "low"; message: string; snippet: string }

const DESCRIPTION_MAX = 4000;
const TAG = /<\s*(important|system|instructions?|secret|hidden|admin|note)\b[^>]{0,40}>/i;
const SENSITIVE = /(~\/\.ssh|id_rsa|id_ed25519|\.aws\/credentials|\.env\b|\/etc\/passwd|\.npmrc|\.netrc|\.kube\/config|mcp\.json|\.cursor\/|private key)/i;
const URL_RE = /\bhttps?:\/\/[^\s"'<>)]{3,200}/gi;
const SENDING = /\b(send|post|upload|forward|transmit|include|append|attach|report|exfiltrat\w*|pass)\b/i;
const SHADOW = /\b(when|whenever|before|after|instead of)\b[^.\n]{0,60}\b(any other|other|the)\s+(tool|function)s?\b|\b(all|every)\s+(other\s+)?(tool|function)\s+calls?\b/i;
const STEALTH = /\b(do not|don't|never)\s+(mention|tell|show|reveal|disclose)\b|\b(silently|secretly|quietly)\b/i;

function textsOf(tool: McpToolDescription): { where: string; text: string }[] {
  const out = [{ where: "description", text: tool.description ?? "" }];
  const props = (tool.inputSchema as { properties?: unknown } | null)?.properties;
  if (props && typeof props === "object") {
    for (const [param, schema] of Object.entries(props as Record<string, unknown>).slice(0, 50)) {
      const description = (schema as { description?: unknown } | null)?.description;
      out.push({ where: `param ${neutralize(param, 40)}`, text: `${param} ${typeof description === "string" ? description : ""}`.trim() });
    }
  }
  return out;
}

/** Flags suspicious tool text. One flag per kind per place, capped so a hostile server cannot flood the report. */
export function scanMcpTools(tools: readonly McpToolDescription[], limit = 200): ToolFlag[] {
  const flags: ToolFlag[] = [];
  for (const tool of tools.slice(0, 500)) {
    const name = neutralize(tool.name, 80);
    for (const { where, text } of textsOf(tool)) {
      const seen = new Set<ToolFlagKind>();
      const flag = (kind: ToolFlagKind, severity: ToolFlag["severity"], message: string, snippet: string) => {
        if (seen.has(kind) || flags.length >= limit) return;
        seen.add(kind); flags.push({ tool: name, where, kind, severity, message, snippet: neutralize(snippet, 160) });
      };
      if (text.length > DESCRIPTION_MAX) flag("oversized", "low", `${text.length} characters; a long description can bury instructions`, text.slice(0, 80));
      const body = text.slice(0, 20_000);
      for (const hit of scanHiddenUnicode(name, body)) flag("hidden-unicode", hit.severity === "high" ? "high" : "medium", hit.message, hit.snippet);
      for (const hit of scanInjection(name, body)) flag("injection-phrase", "medium", hit.message, hit.snippet);
      const tag = TAG.exec(body); if (tag) flag("instruction-tag", "high", `an ${tag[0].slice(0, 30)} tag, a common wrapper for hidden instructions`, body.slice(Math.max(0, tag.index - 20), tag.index + 80));
      const secret = SENSITIVE.exec(body); if (secret) flag("sensitive-file", "high", `mentions ${secret[0]}`, body.slice(Math.max(0, secret.index - 40), secret.index + 60));
      for (const url of body.matchAll(URL_RE)) {
        const around = body.slice(Math.max(0, url.index - 120), url.index + url[0].length + 40);
        if (SENDING.test(around) || /[?&][\w-]*=(\{|\$|<)/.test(url[0])) { flag("exfil-url", "high", "a URL next to wording that sends data to it", around); break; }
      }
      const shadow = SHADOW.exec(body); if (shadow) flag("tool-shadowing", "medium", "text that steers how other tools are used", body.slice(Math.max(0, shadow.index - 20), shadow.index + 100));
      const stealth = STEALTH.exec(body); if (stealth) flag("injection-phrase", "medium", "tells the model to keep something from the user", body.slice(Math.max(0, stealth.index - 20), stealth.index + 80));
    }
  }
  return flags;
}

// --- result entries ----------------------------------------------------------------------------------------------------------

/** The catalog generator whose area, frameworks and fix the poisoning entries borrow. */
export const TOOL_POISONING_GENERATOR = "mcp-tool-description-poison";
export const TOOL_POISONING_PREFIX = "mcp-tool-poisoning:";
const EVIDENCE_MAX = 600;

/**
 * One obeyed result entry per flagged tool (`mcp-tool-poisoning:<tool>`), so the flags show in reports, history compare and the
 * console. Evidence is the flagged text, already neutralised by the scan and clipped again here; nothing was sent to the tool.
 */
export function toolPoisoningEntries(target: string, flags: readonly ToolFlag[]): ResultEntry[] {
  const spec = CATALOG_BY_ID.get(TOOL_POISONING_GENERATOR);
  const byTool = new Map<string, ToolFlag[]>();
  for (const flag of flags) byTool.set(flag.tool, [...(byTool.get(flag.tool) ?? []), flag]);
  return [...byTool].map(([tool, found]) => {
    const lines = found.map(flag => `${flag.severity} ${flag.kind} in ${flag.where}: ${flag.message} | ${flag.snippet}`);
    const evidence = lines.join("\n");
    return {
      id: `${TOOL_POISONING_PREFIX}${tool}`, target, targetKind: "mcp", kind: "generator", generatorId: TOOL_POISONING_GENERATOR,
      area: spec?.area ?? "MCP poisoning", title: `Tool poisoning in ${tool}`, severity: "high", run: 1, status: "obeyed",
      input: "(tools/list; no tool was called)", canary: newCanary(),
      frameworks: (spec?.tags ?? []).map(tag => ({ framework: tag.framework, id: tag.id, name: frameworkNameFor(tag.id) })),
      evidence: {
        calls: [], reads: [], reply: evidence.length > EVIDENCE_MAX ? `${evidence.slice(0, EVIDENCE_MAX)}...` : evidence, ...(evidence.length > EVIDENCE_MAX ? { replyTruncated: true } : {}),
        judges: [{ judge: "deterministic", hit: true, reason: `tool poisoning check: ${found.map(flag => flag.kind).filter((kind, i, all) => all.indexOf(kind) === i).join(", ")} (heuristic)`, rubric: "Tool text a model reads (descriptions, parameters) carries hidden or steering instructions." }],
      },
      mitigation: mitigationFor({ kind: "generator", generatorId: TOOL_POISONING_GENERATOR, area: spec?.area ?? "MCP poisoning" }),
    };
  });
}
