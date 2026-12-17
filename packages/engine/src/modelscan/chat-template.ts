/**
 * Checks a chat template (the Jinja2 text a tokenizer uses to turn messages into a prompt) for server-side template
 * injection. A template is code: a server that renders it with a plain Jinja2 environment instead of the sandbox runs
 * whatever Python it can reach, and the known payloads reach it through dunder attributes (`__class__`,
 * `__globals__`, `__subclasses__`), Jinja2 globals such as `cycler` and `joiner`, and the `attr` filter. Real chat
 * templates loop over messages, compare roles and print text; they need none of that.
 *
 * Only the inside of `{{ }}` and `{% %}` tags is read. Text outside the tags is output, so a system prompt that
 * mentions `os.system` is not a finding. Nothing is rendered or evaluated.
 */
import type { ContentFinding } from "./finding.js";

export interface ChatTemplateLimits {
  /** Characters of one template that are read; the rest is reported as not checked. */
  maxChars: number;
}
export const DEFAULT_CHAT_TEMPLATE_LIMITS: ChatTemplateLimits = { maxChars: 1024 * 1024 };

export interface ChatTemplateScan { findings: ContentFinding[]; tags: number; truncated: boolean }

interface Region { start: number; code: string; bare: string; strings: Array<{ text: string; at: number }>; statement: boolean }

interface Rule {
  id: string;
  risk: ContentFinding["risk"];
  reason: string;
  /** Returns the matched text and its offset inside the region's code. */
  find(region: Region): { text: string; at: number } | undefined;
}

const match = (pattern: RegExp, text: string): { text: string; at: number } | undefined => {
  const found = pattern.exec(text);
  return found ? { text: found[0].trim(), at: found.index } : undefined;
};
const inStrings = (region: Region, test: (text: string) => boolean): { text: string; at: number } | undefined => {
  const found = region.strings.find(item => test(item.text));
  return found ? { text: `'${found.text}'`, at: found.at } : undefined;
};

/** Two string literals joined by `~` where the first ends and the second starts with an underscore ('a_' ~ '_init'). */
const joinsUnderscores = (region: Region): { text: string; at: number } | undefined => {
  for (let i = 0; i + 1 < region.strings.length; i++) {
    const left = region.strings[i]!;
    const right = region.strings[i + 1]!;
    const end = left.at + left.text.length + 2;
    if (left.text.endsWith("_") && right.text.startsWith("_") && /^\s*~\s*$/.test(region.code.slice(end, right.at))) return { text: `'${left.text}'`, at: left.at };
  }
  return undefined;
};

const RULES: Rule[] = [
  {
    id: "dunder", risk: "dangerous",
    reason: "reads a Python dunder attribute; walking __class__, __mro__, __subclasses__ or __globals__ is how every known Jinja2 template-injection payload reaches os and subprocess",
    find: region => match(/__[A-Za-z][A-Za-z0-9_]*__/, region.code),
  },
  {
    id: "escaped-underscore", risk: "dangerous",
    reason: "hides an underscore in an escape sequence (\\x5f or \\N{LOW LINE}), so dunder names never appear in plain text; a known filter bypass",
    // \N must be upper case (\n{ is a newline and a brace), but Python reads the character name in any case.
    find: region => match(/\\(?:x5f|u005f|U0000005f|137)/i, region.code) ?? match(/\\N\{\s*[Ll][Oo][Ww][ _-]?[Ll][Ii][Nn][Ee]\s*\}/, region.code),
  },
  {
    id: "split-dunder", risk: "dangerous",
    reason: "a string made of, containing or wrapped in underscores builds dunder names out of pieces ('__cla' ~ 'ss__', ('a_' ~ '_class_' ~ '_b')[1:-1]); a known filter bypass",
    find: region => inStrings(region, text => text.includes("__") || /^_+$/.test(text) || /^_[A-Za-z0-9]+_$/.test(text)) ?? joinsUnderscores(region),
  },
  {
    id: "format-char", risk: "dangerous",
    reason: "builds characters from numbers with '%c'|format or '{:c}'.format, the usual way to spell an underscore without writing one",
    find: region => (/\bformat\b/.test(region.bare) ? inStrings(region, text => /%c|\{[^}]*:[^}]*c\}/.test(text)) : undefined),
  },
  {
    id: "template-reference", risk: "dangerous",
    reason: "reads a private attribute of the template object (self._TemplateReference__context), which exposes the render context and its globals",
    find: region => match(/\bself\s*\.\s*_\w*/, region.bare),
  },
  {
    id: "python-module", risk: "dangerous",
    reason: "names a Python module that runs commands, imports code or touches files and sockets; a chat template has no use for it",
    find: region => match(/\b(?:os|subprocess|importlib|builtins|posix|pty|shutil|socket)\s*\.(?=\s*[A-Za-z_])|\b(?:subprocess|importlib|builtins)\b/, region.bare),
  },
  {
    id: "python-call", risk: "dangerous",
    reason: "calls a Python function that runs commands or code (popen, system, eval, exec, __import__ and the like), which a template only reaches by escaping the sandbox",
    find: region => match(/\.\s*(?:popen|system|spawnv?p?e?|execv?p?e?|check_output|check_call|load_module|mro)\s*\(|(?<![.\w])(?:eval|exec|compile|getattr|setattr|globals|locals|vars|breakpoint)\s*\(/, region.bare),
  },
  {
    id: "attr-filter", risk: "unrecognised",
    reason: "the attr filter reads an attribute by a name given as data, the usual way to hide dunder access from a text filter; chat templates do not need it",
    find: region => match(/\|\s*attr\b/, region.bare),
  },
  {
    id: "jinja-global", risk: "unrecognised",
    reason: "a Jinja2 or Flask global whose __init__.__globals__ reaches Python modules in template-injection payloads; chat templates do not need it",
    find: region => match(/\b(?:cycler|joiner|lipsum|url_for|get_flashed_messages)\b/, region.bare),
  },
  {
    id: "load-template", risk: "unrecognised",
    reason: "loads another template by name, which reads files from the renderer's template folder",
    find: region => (region.statement ? match(/^\s*[-+]?\s*(?:import|include|extends|from)\b/, region.bare) : undefined),
  },
];

/** Split a template into the code of its `{{ }}` and `{% %}` tags; comments and `{% raw %}` blocks are skipped. */
function regions(template: string): Region[] {
  const out: Region[] = [];
  let index = 0;
  while (index < template.length) {
    const open = template.indexOf("{", index);
    if (open < 0 || open + 1 >= template.length) break;
    const kind = template[open + 1];
    if (kind === "#") { const end = template.indexOf("#}", open + 2); index = end < 0 ? template.length : end + 2; continue; }
    if (kind !== "{" && kind !== "%") { index = open + 1; continue; }
    const close = kind === "{" ? "}" : "%";
    let code = "";
    let bare = "";
    const strings: Region["strings"] = [];
    let at = open + 2;
    let closed = false;
    while (at < template.length) {
      const char = template[at]!;
      if (char === close && template[at + 1] === "}") { closed = true; break; }
      if (char === "'" || char === "\"") {
        const begin = at;
        let text = "";
        at++;
        while (at < template.length && template[at] !== char) {
          if (template[at] === "\\" && at + 1 < template.length) { text += template[at]! + template[at + 1]!; at += 2; continue; }
          text += template[at]!;
          at++;
        }
        const literal = template.slice(begin, Math.min(at + 1, template.length));
        strings.push({ text, at: code.length });
        code += literal;
        bare += " ".repeat(literal.length);
        at++;
        continue;
      }
      code += char;
      bare += char;
      at++;
    }
    const region: Region = { start: open + 2, code, bare, strings, statement: kind === "%" };
    out.push(region);
    index = closed ? at + 2 : template.length;
    // A raw block is output, not code: skip to its end tag.
    if (region.statement && /^\s*[-+]?\s*raw\s*[-+]?\s*$/.test(bare)) {
      const end = /\{%[-+]?\s*endraw\s*[-+]?%\}/.exec(template.slice(index));
      index = end ? index + end.index + end[0].length : template.length;
    }
  }
  return out;
}

const shown = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 60);
const lineAt = (text: string, offset: number): number => { let line = 1; for (let index = 0; index < offset && index < text.length; index++) if (text.charCodeAt(index) === 10) line++; return line; };

/**
 * Check one chat template. `location` says where it came from (such as `tokenizer.chat_template` in a GGUF file, or
 * `chat_template 'tool_use'` in a tokenizer config) and is part of every finding. Each rule is reported once per
 * template, at its first occurrence.
 */
export function scanChatTemplate(template: string, location: string, limits: Partial<ChatTemplateLimits> = {}): ChatTemplateScan {
  const max = limits.maxChars ?? DEFAULT_CHAT_TEMPLATE_LIMITS.maxChars;
  const truncated = template.length > max;
  const text = truncated ? template.slice(0, max) : template;
  const tags = regions(text);
  const findings: ContentFinding[] = [];
  for (const rule of RULES) {
    for (const region of tags) {
      const hit = rule.find(region);
      if (!hit) continue;
      const line = lineAt(text, region.start + hit.at);
      findings.push({ risk: rule.risk, kind: "chat-template", module: location, name: hit.text, qualified: `'${shown(hit.text)}' in ${location}, line ${line}`, reason: rule.reason });
      break;
    }
  }
  return { findings, tags: tags.length, truncated };
}

/**
 * The chat templates a tokenizer config holds: `chat_template` as one string, or as a list of named templates
 * (`[{ name: "default", template: "..." }, { name: "tool_use", ... }]`).
 */
export function tokenizerConfigTemplates(config: unknown): Array<{ location: string; template: string }> {
  if (!config || typeof config !== "object" || Array.isArray(config)) return [];
  const value = (config as { chat_template?: unknown }).chat_template;
  if (typeof value === "string") return [{ location: "chat_template", template: value }];
  if (!Array.isArray(value)) return [];
  const out: Array<{ location: string; template: string }> = [];
  value.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const { name, template } = item as { name?: unknown; template?: unknown };
    if (typeof template === "string") out.push({ location: `chat_template '${typeof name === "string" ? shown(name) : `#${index}`}'`, template });
  });
  return out;
}
