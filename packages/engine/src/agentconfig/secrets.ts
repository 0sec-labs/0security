/** Decides whether a configuration value looks like a credential. Values are never stored or printed: callers get a redacted description. */
const PROVIDER_PREFIXES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/, label: "Anthropic-style key" },
  { pattern: /^sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}$/, label: "OpenAI-style key" },
  { pattern: /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}$/, label: "GitHub token" },
  { pattern: /^github_pat_[A-Za-z0-9_]{40,}$/, label: "GitHub fine-grained token" },
  { pattern: /^glpat-[A-Za-z0-9_-]{16,}$/, label: "GitLab token" },
  { pattern: /^xox[abprs]-[A-Za-z0-9-]{10,}$/, label: "Slack token" },
  { pattern: /^(?:AKIA|ASIA)[A-Z0-9]{16}$/, label: "AWS access key id" },
  { pattern: /^AIza[A-Za-z0-9_-]{35}$/, label: "Google API key" },
  { pattern: /^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}$/, label: "Stripe key" },
  { pattern: /^npm_[A-Za-z0-9]{30,}$/, label: "npm token" },
  { pattern: /^hf_[A-Za-z0-9]{30,}$/, label: "Hugging Face token" },
  { pattern: /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/, label: "JSON web token" },
];
const REFERENCE = /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[^}]*\}|\$\{\{[^}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%|<[^>]*>|\[[^\]]*\])$/;
const PLACEHOLDER = /(?:^|[^a-z])(?:your|example|placeholder|changeme|change-me|replace|dummy|redacted|todo|xxx+|none|null|test)(?:[^a-z]|$)/i;
/** Marks a value as made up. Only findings skip it: printed text still redacts it, in case it is real. */
const FAKE = /(?:^|[^a-z])fake(?:[^a-z]|$)/i;
/**
 * A file path, not a credential: relative (./, ../, ~/) or under a folder systems keep at the root, in segments of file-name
 * characters. A path to a key file names where the secret is; it is not the secret. Only findings skip it: printed text still
 * redacts a path that looks random.
 */
const FILE_PATH = /^(?:(?:\.{1,2}|~)\/|\/(?:bin|etc|home|lib|lib64|mnt|nix|opt|private|root|run|sbin|srv|tmp|usr|var|Users|Volumes|Library|Applications|workspace|workspaces)\/)(?:[A-Za-z0-9._@-]+\/)*[A-Za-z0-9._@-]*$/;

export function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const p = count / value.length; bits -= p * Math.log2(p); }
  return bits;
}

export interface SecretMatch { kind: string; redacted: string }

/** `ghp_…[40 characters]`: at most the first four characters and the length. */
export function redact(value: string): string {
  const prefix = [...value].slice(0, Math.min(4, Math.floor(value.length / 4))).join("");
  return `${prefix}... (${[...value].length} characters)`;
}

/** Bearer and Basic prefixes are not part of the credential. */
const strip = (value: string): string => value.trim().replace(/^(?:bearer|basic|token)\s+/i, "").replace(/^["']|["']$/g, "");

export function providerShape(raw: string): string | undefined {
  const value = strip(raw);
  return PROVIDER_PREFIXES.find(entry => entry.pattern.test(value))?.label;
}

const MAX_REFERENCE_DEPTH = 4;

/** Read each braced reference once, including any nested defaults. An unfinished reference has no default. */
function* environmentReferences(value: string) {
  let start = value.indexOf("${");
  while (start >= 0) {
    let depth = 1;
    let end = start + 2;
    for (; end < value.length && depth; end += 1) {
      if (value[end] === "}") depth -= 1;
      else if (value[end] === "$" && value[end + 1] === "{") { depth += 1; end += 1; }
    }
    if (depth) return;
    const body = value.slice(start + 2, end - 1);
    const prefix = /^[A-Za-z_][A-Za-z0-9_]*:-/.exec(body)?.[0];
    yield { start, end, fallback: prefix ? body.slice(prefix.length) : undefined };
    start = value.indexOf("${", end);
  }
}

/** A literal default is a committed value. The depth limit bounds work on nested defaults and joined literal text. */
function scanReferenceValues<T>(raw: string, detect: (value: string) => T | undefined, includeRemainder: boolean, depth = 0): T | undefined {
  if (depth > MAX_REFERENCE_DEPTH) return undefined;
  const value = strip(raw);
  const remainder: string[] = [];
  let end = 0;
  for (const reference of environmentReferences(value)) {
    if (reference.fallback) {
      const found = scanReferenceValues(reference.fallback, detect, includeRemainder, depth + 1);
      if (found !== undefined) return found;
    }
    if (includeRemainder && reference.start > end) remainder.push(value.slice(end, reference.start));
    end = reference.end;
  }
  if (!end || !includeRemainder) return detect(value);
  if (end < value.length) remainder.push(value.slice(end));
  return scanReferenceValues(remainder.join(""), detect, includeRemainder, depth + 1);
}

/** Arguments require a provider-shaped token, either directly or in a literal default. */
export function argumentProviderShape(raw: string): string | undefined {
  return scanReferenceValues(raw, providerShape, false);
}

/** A credential held in an env value or header, or nothing when the value is empty, a reference to the environment or a placeholder. */
export function looksLikeSecret(raw: string, { allowEnvPlaceholders = false }: { allowEnvPlaceholders?: boolean } = {}): SecretMatch | undefined {
  return scanReferenceValues(raw, value => literalSecret(value, allowEnvPlaceholders), true);
}

function literalSecret(value: string, allowEnvPlaceholders: boolean): SecretMatch | undefined {
  if (value.length < 8 || REFERENCE.test(value)) return undefined;
  const provider = providerShape(value);
  if (provider) return { kind: provider, redacted: redact(value) };
  if (allowEnvPlaceholders && (FAKE.test(value) || FILE_PATH.test(value))) return undefined;
  if (PLACEHOLDER.test(value) || /^https?:\/\//i.test(value) || /\s/.test(value)) return undefined;
  if (value.length >= 20 && /^[A-Za-z0-9+/=_.~$-]+$/.test(value) && !/^\$[A-Za-z_][A-Za-z0-9_]*(?:[-_.:/]\$[A-Za-z_][A-Za-z0-9_]*)*$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && entropy(value) >= 3.5) return { kind: "high-entropy value", redacted: redact(value) };
  return undefined;
}

/** Text that is safe to print: URL credentials and query values, provider-shaped keys and high-entropy words are replaced by a redacted form. */
export function scrub(text: string): string {
  return text.slice(0, 20000)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1***@")
    .replace(/(\bhttps?:\/\/[^\s?#"']*)\?[^\s#"']*/gi, "$1?...")
    .replace(/[^\s"'`,;()[\]{}<>|&\\]+/g, part => {
      // KEY=value, and NAME:-value inside ${NAME:-value} (the braces already split the word).
      const fallback = /^[A-Za-z_][A-Za-z0-9_]*:-/.exec(part);
      const bare = fallback ? part.slice(fallback[0].length) : part.replace(/^[^=]*=/, "");
      const secret = part.length >= 8 ? looksLikeSecret(bare) : undefined;
      return secret ? `${part.slice(0, part.length - bare.length)}${secret.redacted}` : part;
    });
}
