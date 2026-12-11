import { Backing, Reader, ScanError } from "./reader.js";

const MAX_KV_ENTRIES = 4096;
const MAX_TEMPLATE_BYTES = 64 * 1024;

const GGUF_VALUE_TYPE_SIZES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];

export interface GgufTemplate {
  location: string;
  content: string;
}

export interface GgufTemplateResult {
  templates: GgufTemplate[];
  truncated?: boolean;
  error?: string;
}

/** Extract `tokenizer.chat_template*` metadata from a GGUF backing store. */
export function extractGgufChatTemplates(backing: Backing): GgufTemplateResult {
  const reader = new Reader(backing);
  const templates: GgufTemplate[] = [];

  try {
    // Magic + version
    const magic = reader.take(4);
    if (magic.length < 4 || magic.toString("latin1", 0, 4) !== "GGUF") return { templates: [], error: "not a GGUF file" };

    const version = reader.uint(4);
    if (version !== 2 && version !== 3) return { templates: [], error: `unsupported GGUF version ${version}` };

    reader.uint(8); // tensorCount (skip)
    const kvCount = Math.min(reader.uint(8), MAX_KV_ENTRIES);

    let truncated = false;
    for (let i = 0; i < kvCount; i++) {
      const keyLength = reader.uint(8);
      if (keyLength > MAX_TEMPLATE_BYTES) { truncated = true; break; }
      const keyBytes = reader.take(keyLength);
      if (keyBytes.length < keyLength) { truncated = true; break; }
      const key = keyBytes.toString("utf8");

      const valueType = reader.uint(4);
      if (valueType < 0 || valueType > 12) return { templates, error: `invalid GGUF value type ${valueType} at KV ${i}` };

      const sizeOf = GGUF_VALUE_TYPE_SIZES[valueType] ?? 0;
      let valueString: string | undefined;

      if (valueType === 8) { // string
        const strLen = reader.uint(8);
        if (strLen > MAX_TEMPLATE_BYTES) { truncated = true; break; }
        const strBytes = reader.take(strLen);
        if (strBytes.length < strLen) { truncated = true; break; }
        valueString = strBytes.toString("utf8");
      } else if (valueType === 9) { // array
        const elemType = reader.uint(4);
        if (elemType < 0 || elemType > 12) return { templates, error: `invalid GGUF array element type ${elemType} at KV ${i}` };
        const elemSize = GGUF_VALUE_TYPE_SIZES[elemType] ?? 0;
        const arrayCount = reader.uint(8);
        if (elemType === 8 && arrayCount > 0) {
          // string array: each element is u64 len + UTF-8 text
          const joined: string[] = [];
          let arrayOk = true;
          for (let j = 0; j < Math.min(arrayCount, 1000); j++) {
            const elLen = reader.uint(8);
            if (elLen > MAX_TEMPLATE_BYTES) { arrayOk = false; truncated = true; break; }
            const elBytes = reader.take(elLen);
            if (elBytes.length < elLen) { arrayOk = false; truncated = true; break; }
            joined.push(elBytes.toString("utf8"));
          }
          if (!arrayOk) break;
          valueString = joined.join("\n");
        } else {
          reader.skip(Math.min(reader.remaining, arrayCount * elemSize));
        }
      } else if (sizeOf > 0) {
        reader.skip(sizeOf);
      }

      if ((key === "tokenizer.chat_template" || key.startsWith("tokenizer.chat_template.")) && valueString !== undefined) {
        templates.push({ location: `GGUF metadata:${key}`, content: valueString });
        if (templates.length >= 64) { truncated = true; break; }
      }
    }
    return { templates, ...(truncated ? { truncated: true } : {}) };
  } catch (error) {
    if (error instanceof ScanError) return { templates, error: error.message };
    throw error;
  }
}

export interface TokenizerConfigTemplate {
  location: string;
  content: string;
}

/** Extract chat_template(s) from a `tokenizer_config.json` text. Size is capped by the caller. */
export function extractTokenizerConfigTemplates(text: string): TokenizerConfigTemplate[] {
  const templates: TokenizerConfigTemplate[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return templates; }
  if (!parsed || typeof parsed !== "object") return templates;
  const obj = parsed as Record<string, unknown>;
  const raw = obj["chat_template"];
  if (raw === undefined || raw === null) return templates;

  if (typeof raw === "string") {
    templates.push({ location: "tokenizer_config.json:chat_template", content: raw });
    return templates;
  }

  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const item = entry as Record<string, unknown>;
      const template = item["template"];
      const name = item["name"];
      if (typeof template !== "string") return;
      const suffix = typeof name === "string" && name ? ` (${name})` : "";
      templates.push({ location: `tokenizer_config.json:chat_template[${index}]${suffix}`, content: template });
    });
  }
  return templates;
}

export interface SstiFinding {
  pattern: string;
  location: string;
  reason: string;
}

/** Scan a Jinja2 chat template for server-side template injection indicators. */
export function scanChatTemplate(content: string, location: string): SstiFinding[] {
  const findings: SstiFinding[] = [];
  const seen = new Set<string>();

  const add = (pattern: string, reason: string) => {
    const key = `${pattern}\u0000${location}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ pattern, location, reason });
  };

  const blockRe = /\{\{[\s\S]*?\}\}|{%[\s\S]*?%}|{#[\s\S]*?#\}/g;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(content))) blocks.push(m[0]);
  const allText = blocks.join("\n") + "\n" + content.replace(blockRe, " ");

  // Dunder introspection
  const dunders = ["__class__", "__mro__", "__subclasses__", "__globals__", "__builtins__", "__import__", "__init__", "__code__", "__closure__", "__dict__", "__getattribute__"];
  for (const d of dunders) {
    if (allText.includes(d)) add(d, `Dunder introspection '${d}' can expose Python internals`);
  }

  // Escaped dunders (\x5f, \u005f)
  if (/\\x5f{2}|\\u005f{2}|\\x5f[^_]*__|__[^_]*\\x5f|\\u005f[^_]*__|__[^_]*\\u005f/.test(allText)) add("escaped-dunder", "Hex/unicode-escaped underscores hide dunder attribute access");

  // |attr( filter tricks
  if (/\|attr\s*\(/.test(allText)) add("|attr(", "`|attr(` filter bypasses attribute-access sandboxing");

  // Sandbox-escape helpers (only when chained directly to dunder/attr/subscript access)
  const helperRe = /\b(?:cycler|joiner|lipsum|namespace)\b/g;
  const helperMatches = allText.match(helperRe);
  if (helperMatches) {
    const hasChain = /\b(?:cycler|joiner|lipsum)\b(?:\([^)]*\))?\s*(?:\.__|\|attr\s*\(|\[\s*['"])/.test(allText)
      || /\bnamespace\b(?:\([^)]*\))?\s*(?:\.__|\|attr\s*\(|\[\s*['"]__)/.test(allText);
    if (hasChain) {
      for (const h of [...new Set(helperMatches)]) {
        if (h === "namespace" && !/\bnamespace\b(?:\([^)]*\))?\s*(?:\.__|\|attr\s*\(|\[\s*['"]__)/.test(allText)) continue;
        add(h, `Jinja2 sandbox-escape helper '${h}' chained to dunder/attribute access`);
      }
    }
  }

  // Execution sinks inside Jinja tags
  const sinkRe = /\bos\b\.(?:system|popen|exec|spawn)|\bsubprocess\b|\bPopen\b|\bimportlib\b|\b(?:eval|exec)\s*\(/;
  if (blocks.some(block => sinkRe.test(block))) {
    add("execution-sink", "Execution sink (os.system/popen, subprocess, Popen, importlib, eval/exec) inside a Jinja tag");
  }

  // Bracket indexing of dunders
  if (/\[\s*['"]__[a-z_]+__['"]\s*\]/.test(allText)) add("['__dunder__']", "Bracket-indexed dunder attribute access");

  return findings;
}
