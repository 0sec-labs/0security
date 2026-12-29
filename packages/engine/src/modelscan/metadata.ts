/**
 * Checks the text files that ship next to model weights (config.json, generation and adapter configs, README and model
 * cards, YAML files) for what should not be there: credentials, links to places attackers use to stage payloads or
 * collect data, and names the operator has put on a blocklist. The files are read as text and never parsed as code.
 * Secret values are never stored or printed: a finding carries the kind of credential and a redacted form only.
 */
import { providerShape, looksLikeSecret, redact } from "../agentconfig/secrets.js";
import type { ContentFinding } from "./finding.js";

export interface MetadataLimits {
  /** Characters read from one file. Default 4 MB. */
  maxChars: number;
  /** Findings kept per file. Default 50. */
  maxFindings: number;
}
export const DEFAULT_METADATA_LIMITS: MetadataLimits = { maxChars: 4 * 1024 * 1024, maxFindings: 50 };
export interface MetadataScan { findings: ContentFinding[]; truncated: boolean }

const METADATA_NAMES = new Set([
  "config.json", "generation_config.json", "preprocessor_config.json", "adapter_config.json", "processor_config.json", "params.json",
  "readme.md", "model_card.md", "modelcard.md", "model-card.md", "metadata.md",
]);

/** True for a file name (lower case, no folder) whose text is checked: model configs, model cards and YAML. */
export function isMetadataFileName(name: string): boolean {
  return METADATA_NAMES.has(name) || name.endsWith(".yaml") || name.endsWith(".yml");
}

/** Key names that hold a credential; the value is then checked with the shared secret heuristics. */
const SECRET_KEY = /(?:token(?!iz)|secret|passw(?:or)?d|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|credential|bearer)/i;
/** Key names that contain "token" or "key" but hold ids, counts and special-token strings. */
const NOT_SECRET_KEY = /(?:_ids?|tokens|_length|_len|_size|_type|_class|_map|_dim|_count|_index|_prob|_penalty|_tokenizer|_file|_path)$|^(?:bos|eos|pad|unk|sep|cls|mask|additional_special)_token/i;
const ASSIGNMENT = /(["']?)([A-Za-z0-9_.-]{2,64})\1\s*[:=]\s*["']?([^"'\s,}#]{8,})/g;
const WORD = /[A-Za-z0-9_\-.+/=]{16,}/g;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const URL_PATTERN = /\b(?:https?|ftp):\/\/[^\s<>"'`)\]}|\\]+/gi;
/** Any scheme with a user and password before the host: `postgres://user:pass@host`. */
const CREDENTIAL_URL = /\b([a-z][a-z0-9+.-]{1,20}):\/\/([^\s/@:"'<>]{1,64}):([^\s/@"'<>]{1,200})@([^\s/:"'<>?#]{1,200})/gi;

/** Hosts used to stage payloads, shorten links, tunnel to a laptop or catch callbacks. Matched as a suffix of the URL host. */
const SUSPICIOUS_HOSTS: Array<{ hosts: string[]; why: string }> = [
  { hosts: ["pastebin.com", "paste.ee", "hastebin.com", "ghostbin.com", "rentry.co", "transfer.sh", "file.io", "anonfiles.com", "temp.sh"], why: "a paste or anonymous file-drop site, often used to stage payloads" },
  { hosts: ["bit.ly", "tinyurl.com", "is.gd", "cutt.ly", "rebrand.ly", "t.ly", "shorturl.at"], why: "a link shortener that hides where it leads" },
  { hosts: ["ngrok.io", "ngrok.app", "ngrok-free.app", "trycloudflare.com", "serveo.net", "loca.lt", "localtunnel.me"], why: "a tunnel to someone's own machine" },
  { hosts: ["webhook.site", "requestbin.net", "pipedream.net", "interact.sh", "oast.fun", "oast.pro", "oast.live", "oast.site", "burpcollaborator.net"], why: "a request catcher, used to collect data sent from the victim" },
];
const WEBHOOK_PATHS: Array<{ host: string; path: RegExp; why: string }> = [
  { host: "discord.com", path: /^\/api\/webhooks\//, why: "a Discord webhook that anyone holding the link can post to" },
  { host: "discordapp.com", path: /^\/api\/webhooks\//, why: "a Discord webhook that anyone holding the link can post to" },
  { host: "hooks.slack.com", path: /^\/services\//, why: "a Slack webhook that anyone holding the link can post to" },
];
const DOWNLOAD_EXTENSION = /\.(?:exe|dll|so|dylib|sh|bash|ps1|bat|cmd|py|pyc|jar|pkl|pickle|pt|pth|bin|ckpt|joblib|zip|tar|tgz|gz|7z|whl)$/i;

const printable = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

/** A URL as it is shown: no credentials, no query string or fragment. */
function shownUrl(url: URL): string {
  return printable(`${url.protocol}//${url.host}${url.pathname}${url.search || url.hash ? "?..." : ""}`);
}

function ipLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

/** Why a URL is worth a look, or undefined for an ordinary link. */
export function suspiciousUrl(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  const host = url.hostname.toLowerCase();
  // This machine: localhost, the 127.0.0.0/8 loopback block, and the unspecified address that serving examples print
  // (`vllm serve` and llama.cpp listen on 0.0.0.0). None of them reaches another host.
  if (host === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "0.0.0.0" || host === "[::1]" || host === "[::]") return undefined;
  if (ipLiteral(host)) return "points at a bare IP address instead of a named host";
  if (host.split(".").some(label => label.startsWith("xn--"))) return "uses a punycode host name, which can imitate a well-known domain";
  for (const group of SUSPICIOUS_HOSTS) if (group.hosts.some(item => host === item || host.endsWith(`.${item}`))) return group.why;
  for (const hook of WEBHOOK_PATHS) if (host === hook.host && hook.path.test(url.pathname)) return hook.why;
  if (url.protocol !== "https:" && DOWNLOAD_EXTENSION.test(url.pathname)) return "downloads a file that can run or be unpickled, without TLS";
  return undefined;
}

/**
 * Lines of skops model-card front matter. skops' `Card.get_model` before 0.13.0 loads a `model_file` that is not a
 * `.skops` file with joblib, which unpickles it, without asking (CVE-2025-54886).
 */
function skopsCardModelFile(text: string): { file: string; line: number } | undefined {
  if (!text.startsWith("---")) return undefined;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return undefined;
  const front = text.slice(0, end);
  if (!/^\s*(?:-\s*skops\b|tags:.*\bskops\b|model_format:\s*["']?pickle\b|library_name:\s*["']?(?:sklearn|scikit-learn)\b)/im.test(front)) return undefined;
  const lines = front.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*model_file:\s*["']?([^"'\s#]+)/.exec(lines[i]!);
    if (match && !/\.skops$/i.test(match[1]!)) return { file: match[1]!, line: i + 1 };
  }
  return undefined;
}

/**
 * Check one metadata file's text. `name` labels the findings; `blocklist` patterns match case-insensitively anywhere in
 * a line.
 */
export function scanMetadataText(text: string, name: string, options: { blocklist?: readonly string[]; limits?: Partial<MetadataLimits> } = {}): MetadataScan {
  const limits = { ...DEFAULT_METADATA_LIMITS, ...options.limits };
  const findings: ContentFinding[] = [];
  const seen = new Set<string>();
  let truncated = text.length > limits.maxChars;
  const body = truncated ? text.slice(0, limits.maxChars) : text;
  const add = (finding: ContentFinding): void => {
    if (seen.has(finding.qualified)) return;
    if (findings.length >= limits.maxFindings) { truncated = true; return; }
    seen.add(finding.qualified);
    findings.push(finding);
  };
  const secret = (line: number, kind: string, redacted: string): void => add({
    risk: "dangerous", kind: "metadata-secret", module: "metadata", name: kind, qualified: `${kind} on line ${line} of ${name} (${redacted})`,
    reason: "a credential shipped with the model: anyone who downloads it can use it. Revoke it and remove it from the file and its history",
  });
  const patterns = (options.blocklist ?? []).map(item => item.trim()).filter(Boolean).map(item => ({ pattern: item, lower: item.toLowerCase() }));
  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const number = index + 1;
    if (PRIVATE_KEY.test(line)) secret(number, "private key", "PEM block");
    const flagged = new Set<string>();
    for (const match of line.matchAll(ASSIGNMENT)) {
      const key = match[2]!;
      const value = match[3]!;
      if (!SECRET_KEY.test(key) || NOT_SECRET_KEY.test(key)) continue;
      const hit = looksLikeSecret(value);
      if (hit) { flagged.add(value); secret(number, hit.kind === "high-entropy value" ? `secret in '${printable(key)}'` : hit.kind, hit.redacted); }
    }
    for (const match of line.matchAll(WORD)) {
      const word = match[0].replace(/^[-.=/+]+|[-.=/+]+$/g, "");
      if (flagged.has(word)) continue;
      const kind = providerShape(word);
      if (kind) secret(number, kind, redact(word));
    }
    for (const match of line.matchAll(CREDENTIAL_URL)) {
      if (looksLikePlaceholder(match[3]!)) continue;
      secret(number, "credentials in a URL", printable(`${match[1]}://${match[2]!.slice(0, 2)}...:***@${match[4]}`));
    }
    for (const match of line.matchAll(URL_PATTERN)) {
      const raw = match[0].replace(/[.,;:!?]+$/, "");
      let url: URL;
      try { url = new URL(raw); } catch { continue; }
      const why = suspiciousUrl(raw);
      if (why) add({ risk: "unrecognised", kind: "metadata-url", module: "metadata", name: url.hostname.toLowerCase(), qualified: `URL ${shownUrl(url)} on line ${number} of ${name}`, reason: why });
    }
    if (patterns.length) {
      const lower = line.toLowerCase();
      for (const item of patterns) {
        if (!lower.includes(item.lower)) continue;
        add({ risk: "dangerous", kind: "metadata-blocklist", module: "blocklist", name: printable(item.pattern), qualified: `blocklist pattern '${printable(item.pattern)}' on line ${number} of ${name}`, reason: "matches a pattern passed with --blocklist" });
      }
    }
  }
  const card = skopsCardModelFile(body);
  if (card) {
    add({
      risk: "unrecognised", kind: "metadata-card", module: "skops", name: "Card.get_model", qualified: `model_file '${printable(card.file)}' on line ${card.line} of ${name}`,
      reason: "a skops model card that points at a pickle-based file: skops' Card.get_model loads it with joblib, which runs any code it holds",
    });
  }
  return { findings, truncated };
}

/** Blocklist patterns that occur in a path or member name, case-insensitively. */
export function blocklistHits(text: string, blocklist: readonly string[] | undefined): string[] {
  if (!blocklist?.length) return [];
  const lower = text.toLowerCase();
  return blocklist.map(item => item.trim()).filter(item => item && lower.includes(item.toLowerCase()));
}

function looksLikePlaceholder(value: string): boolean {
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* keep the raw text */ }
  return /^(?:\*+|x+|password|pass|secret|changeme|\$\{[^}]*\}|\$[A-Za-z_]\w*|<[^>]*>)$/i.test(decoded);
}
