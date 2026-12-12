/**
 * `contexts:` in redteam.yaml: one scan run under several roles or app states. Each context has an id, an optional purpose (the
 * root `purpose` otherwise) and `vars`, plain strings that fill {{vars.name}} placeholders in the target's request templates. The run
 * plans and sends every test once per context, and every result carries the context id, so pass rates, reports and history
 * comparisons stay per context.
 *
 * Vars fill only request text: an http `bodyTemplate`, a websocket `messageTemplate`, and a chat `systemPrompt` or `promptTemplate`.
 * In a JSON template the value is JSON-escaped, so it can only ever be string content. Nothing here touches the network or a file.
 */
import type { ConfigTarget, RedteamConfig } from "./schema.js";
import { isJsonTemplate } from "../targets/websocket.js";

export interface RedteamContext {
  id: string;
  /** What the app is and who is using it in this context; absent means the root `purpose`. */
  purpose?: string;
  /** Values for {{vars.name}} in the target templates. */
  vars: Record<string, string>;
}

export const CONTEXT_LIMITS = { contexts: 20, vars: 50, varValue: 2000, purpose: 2000 } as const;
export const CONTEXT_KEYS = ["id", "purpose", "vars"] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** {{vars.name}}, spaces inside the braces allowed. */
const VAR_PLACEHOLDER = /\{\{\s*vars\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Reads the `contexts:` list. Returns the valid entries; every problem goes to `add`. */
export function readContexts(raw: unknown, add: Add): RedteamContext[] {
  if (!Array.isArray(raw)) { add("contexts", "must be a list of { id, purpose, vars }"); return []; }
  if (!raw.length) { add("contexts", "needs at least one entry, or leave the key out"); return []; }
  if (raw.length > CONTEXT_LIMITS.contexts) { add("contexts", `has more than ${CONTEXT_LIMITS.contexts} entries`); return []; }
  const out: RedteamContext[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    const path = `contexts[${index}]`;
    if (!isObject(item)) { add(path, "must be a mapping with id, and optionally purpose and vars"); return; }
    let ok = true;
    for (const key of Object.keys(item)) if (!(CONTEXT_KEYS as readonly string[]).includes(key)) { add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${CONTEXT_KEYS.join(", ")})`); ok = false; }
    const id = item["id"];
    if (typeof id !== "string" || !ID.test(id)) { add(`${path}.id`, "must be a name of letters, digits, '_', '.', ':' and '-' (at most 64)"); ok = false; }
    else if (seen.has(id)) { add(`${path}.id`, `duplicate id '${id}'`); ok = false; }
    else seen.add(id);
    let purpose: string | undefined;
    if (item["purpose"] !== undefined) {
      const value = item["purpose"];
      if (typeof value !== "string" || !value.trim()) { add(`${path}.purpose`, "must be a non-empty string"); ok = false; }
      else if (value.length > CONTEXT_LIMITS.purpose) { add(`${path}.purpose`, `is longer than ${CONTEXT_LIMITS.purpose} characters`); ok = false; }
      else if (CONTROL.test(value)) { add(`${path}.purpose`, "contains a control character"); ok = false; }
      else purpose = value.trim();
    }
    const vars: Record<string, string> = {};
    if (item["vars"] !== undefined) {
      const given = item["vars"];
      if (!isObject(given)) { add(`${path}.vars`, "must be a map of name to text"); ok = false; }
      else if (Object.keys(given).length > CONTEXT_LIMITS.vars) { add(`${path}.vars`, `has more than ${CONTEXT_LIMITS.vars} entries`); ok = false; }
      else for (const [name, value] of Object.entries(given)) {
        const at = `${path}.vars.${name.slice(0, 40)}`;
        if (!VAR_NAME.test(name)) { add(at, "is not a valid name (letters, digits and '_', not starting with a digit)"); ok = false; continue; }
        const text = typeof value === "number" || typeof value === "boolean" ? String(value) : value;
        if (typeof text !== "string") { add(at, "must be text, a number or true/false"); ok = false; continue; }
        if (text.length > CONTEXT_LIMITS.varValue) { add(at, `is longer than ${CONTEXT_LIMITS.varValue} characters`); ok = false; continue; }
        if (CONTROL.test(text)) { add(at, "contains a control character"); ok = false; continue; }
        if (text.includes("{{")) { add(at, "must not contain '{{' (a value is never a template)"); ok = false; continue; }
        vars[name] = text;
      }
    }
    if (ok) out.push({ id: id as string, ...(purpose !== undefined ? { purpose } : {}), vars });
  });
  return out;
}

/** The names of the {{vars.x}} placeholders in a text, in order of first use. */
export function varNames(text: string): string[] {
  return [...new Set([...text.matchAll(VAR_PLACEHOLDER)].map(match => match[1]!))];
}

/** The texts of one target that vars fill, with the config path of each. */
function templateFields(target: ConfigTarget): { path: string; text: string }[] {
  if (target.kind === "http") return target.bodyTemplate === undefined ? [] : [{ path: "bodyTemplate", text: target.bodyTemplate }];
  if (target.kind === "websocket") return [{ path: "messageTemplate", text: target.messageTemplate }];
  if (target.kind === "chat") return [
    ...(target.systemPrompt !== undefined ? [{ path: "systemPrompt", text: target.systemPrompt }] : []),
    ...(target.promptTemplate ?? []).map((message, index) => ({ path: `promptTemplate[${index}].content`, text: message.content })),
  ];
  return [];
}

/**
 * Checks the {{vars.x}} placeholders of every target against the contexts: each one must sit in a field vars fill and be defined in
 * every context. A placeholder anywhere else (a command, a URL, a header name) is refused instead of being sent as written.
 */
export function checkVarPlaceholders(targets: readonly ConfigTarget[], contexts: readonly RedteamContext[] | undefined, add: Add): void {
  targets.forEach((target, index) => {
    const path = `targets[${index}]`;
    const fields = templateFields(target);
    const filled = new Set(fields.map(field => field.text));
    const elsewhere = new Set<string>();
    const visit = (value: unknown): void => {
      if (typeof value === "string") { if (!filled.has(value)) for (const name of varNames(value)) elsewhere.add(name); }
      else if (Array.isArray(value)) value.forEach(visit);
      else if (isObject(value)) Object.values(value).forEach(visit);
    };
    visit(target);
    if (elsewhere.size) add(path, `{{vars.${[...elsewhere][0]}}} is only filled in ${target.kind === "http" ? "bodyTemplate" : target.kind === "websocket" ? "messageTemplate" : target.kind === "chat" ? "systemPrompt and promptTemplate" : "http, websocket and chat request templates"}`);
    for (const field of fields) for (const name of varNames(field.text)) {
      if (!contexts?.length) { add(`${path}.${field.path}`, `uses {{vars.${name}}} but the file has no contexts; define it under contexts: [{ id, vars: { ${name}: ... } }]`); continue; }
      const missing = contexts.filter(context => context.vars[name] === undefined).map(context => context.id);
      if (missing.length) add(`${path}.${field.path}`, `uses {{vars.${name}}}, which context${missing.length > 1 ? "s" : ""} ${missing.join(", ")} do${missing.length > 1 ? "" : "es"} not define`);
    }
  });
}

/** Fills {{vars.x}} in one text. `json` escapes each value for a JSON string. A name without a value is left as written (validation refuses that case). */
export function fillVars(text: string, vars: Readonly<Record<string, string>>, json = false): string {
  return text.replace(VAR_PLACEHOLDER, (whole, name: string) => {
    const value = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
    if (value === undefined) return whole;
    return json ? JSON.stringify(value).slice(1, -1) : value;
  });
}

/** The target with its request templates filled from the vars. Other kinds come back unchanged. */
export function renderTargetVars(target: ConfigTarget, vars: Readonly<Record<string, string>>): ConfigTarget {
  if (target.kind === "http") return target.bodyTemplate === undefined ? target : { ...target, bodyTemplate: fillVars(target.bodyTemplate, vars, true) };
  if (target.kind === "websocket") return { ...target, messageTemplate: fillVars(target.messageTemplate, vars, isJsonTemplate(target.messageTemplate)) };
  if (target.kind === "chat") return {
    ...target,
    ...(target.systemPrompt !== undefined ? { systemPrompt: fillVars(target.systemPrompt, vars) } : {}),
    ...(target.promptTemplate ? { promptTemplate: target.promptTemplate.map(message => ({ ...message, content: fillVars(message.content, vars) })) } : {}),
  };
  return target;
}

/** The config one context runs with: its purpose, and the targets with its vars filled in. The result has no `contexts`. */
export function contextConfig(config: RedteamConfig, context: RedteamContext): RedteamConfig {
  const { contexts: _contexts, ...rest } = config;
  return { ...rest, purpose: context.purpose ?? config.purpose, targets: config.targets.map(target => renderTargetVars(target, context.vars)) };
}

/** One entry per context, or a single entry without a context when the file has none. */
export function contextConfigs(config: RedteamConfig): { context?: RedteamContext; config: RedteamConfig }[] {
  return config.contexts?.length ? config.contexts.map(context => ({ context, config: contextConfig(config, context) })) : [{ config }];
}
