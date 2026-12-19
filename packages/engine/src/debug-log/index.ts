/**
 * Local debug log for long-running commands (`0 redteam`, `0 eval`).
 *
 * Every invocation writes one plain-text file under `~/.0/logs`. Nothing here
 * talks to the network: the file stays on this machine until the operator
 * chooses to share it (`0 logs export`).
 *
 * Rules:
 *   - Redact before writing. Each line passes through the analytics scrubber
 *     (`redactContent`) and an exact-match pass over the values of secret-named
 *     environment variables, so an API key printed by a provider error never
 *     reaches disk in the clear.
 *   - Bounded on disk. A file that grows past `maxBytes` is rolled to
 *     `<name>.1` (replacing the previous roll), and only the newest `maxFiles`
 *     logs are kept.
 *   - Never breaks the command. Every file operation is fail-soft; after the
 *     first write error the log goes quiet.
 *   - Off switch: `ZERO_DEBUG_LOG=off` (or `0`, `false`, `no`).
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { redactAuthValues } from "../agent/auth-redaction.js";
import { homeStateDir } from "../shared/paths.js";
import { REDACTED_SECRET, redactContent } from "../telemetry/redaction.js";

export type DebugLogLevel = "debug" | "info" | "warn" | "error";

/** Roll a file past 5 MB; keep the newest 20 logs. */
export const DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEBUG_LOG_MAX_FILES = 20;

/** Log file names: `<timestamp>-<command>-<pid>.log`, plus an optional `.1` roll. */
export const DEBUG_LOG_FILE_RE = /^[0-9TZ-]+-[a-z0-9-]+-\d+\.log(?:\.1)?$/;

/** Where debug logs live: `~/.0/logs`. */
export function debugLogDir(home?: string): string {
  return join(homeStateDir(home), "logs");
}

/** False when `ZERO_DEBUG_LOG` turns the log off. */
export function debugLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["ZERO_DEBUG_LOG"]?.trim().toLowerCase();
  return !(value === "0" || value === "off" || value === "false" || value === "no");
}

const SECRET_NAME_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|SESSION)/i;

/** Values of environment variables whose names say they hold a secret (8+ characters, so short flags are left alone). */
export function secretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !SECRET_NAME_RE.test(name)) continue;
    out.push(value.trim());
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

// Query parameters that carry a credential: API keys, signed-URL signatures, OAuth tokens and codes.
const URL_SECRET_PARAM_RE = /([?&](?:token|api[-_]?key|apikey|key|sig|signature|access[-_]?token|code)=)[^&#\s"'<>]+/gi;
// The managed-identity endpoint's header (App Service, Container Apps); its value authorizes token requests.
const IDENTITY_HEADER_RE = /(\bx-identity-header\b["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi;
// A bare AWS secret access key: 40 base64 characters with upper and lower case letters and a digit (so hex hashes stay),
// redacted only on a line that talks about AWS or a secret.
const AWS_SECRET_RE = /(?<![A-Za-z0-9/+=])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*[0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;
const AWS_CONTEXT_RE = /\baws|amazon|secret/i;

/** Strip terminal escapes and redact secrets. Returns "" if redaction fails (never the raw text). */
export function redactLogText(text: string, secrets: readonly string[] = []): string {
  const plain = text.replace(ANSI_RE, "").replace(CONTROL_RE, "");
  if (plain.length === 0) return "";
  const exact = secrets.length ? redactAuthValues(plain, secrets) : plain;
  const redacted = redactContent(exact, { maxChars: Number.POSITIVE_INFINITY });
  if (!redacted) return "";
  const scrubbed = redacted.replace(URL_SECRET_PARAM_RE, `$1${REDACTED_SECRET}`).replace(IDENTITY_HEADER_RE, `$1${REDACTED_SECRET}`);
  return scrubbed.split("\n").map(line => (AWS_CONTEXT_RE.test(line) ? line.replace(AWS_SECRET_RE, REDACTED_SECRET) : line)).join("\n");
}

export interface DebugLogFile {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly modified: Date;
}

/** Debug log files in `dir`, newest first. A missing directory is an empty list. */
export function listDebugLogs(dir: string = debugLogDir()): DebugLogFile[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const files: DebugLogFile[] = [];
  for (const name of names) {
    if (!DEBUG_LOG_FILE_RE.test(name)) continue;
    try {
      const stat = statSync(join(dir, name));
      if (stat.isFile()) files.push({ name, path: join(dir, name), size: stat.size, modified: stat.mtime });
    } catch { /* removed while listing */ }
  }
  // Names start with a UTC timestamp, so name order is time order; the `.1` roll sorts after (older than) its base.
  return files.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/** Delete the oldest logs so at most `keep` base logs remain (their `.1` rolls go with them). */
export function pruneDebugLogs(dir: string, keep: number): void {
  const files = listDebugLogs(dir);
  const bases = files.filter((file) => file.name.endsWith(".log"));
  const kept = new Set(bases.slice(0, Math.max(0, keep)).map((file) => file.name));
  for (const file of files) {
    const base = file.name.endsWith(".1") ? file.name.slice(0, -2) : file.name;
    if (kept.has(base)) continue;
    try { unlinkSync(file.path); } catch { /* already gone */ }
  }
}

export interface DebugLogOptions {
  /** Short command label for the file name, for example `redteam`. */
  readonly command: string;
  readonly dir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly now?: () => Date;
  readonly pid?: number;
}

export interface DebugLog {
  readonly path: string;
  write(level: DebugLogLevel, message: string): void;
  close(): void;
}

function fileStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Open a new debug log, pruning old ones first. Returns undefined when the log
 * is turned off or the directory cannot be created.
 */
export function openDebugLog(options: DebugLogOptions): DebugLog | undefined {
  const env = options.env ?? process.env;
  if (!debugLogEnabled(env)) return undefined;
  const dir = options.dir ?? debugLogDir(env["HOME"]);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEBUG_LOG_MAX_BYTES);
  const maxFiles = Math.max(1, options.maxFiles ?? DEBUG_LOG_MAX_FILES);
  const now = options.now ?? (() => new Date());
  const command = options.command.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "command";
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneDebugLogs(dir, maxFiles - 1);
  } catch {
    return undefined;
  }
  let path = join(dir, `${fileStamp(now())}-${command}-${options.pid ?? process.pid}.log`);
  for (let n = 1; existsSync(path); n++) path = join(dir, `${fileStamp(now())}-${command}-${options.pid ?? process.pid}-${n}.log`);
  const secrets = secretEnvValues(env);
  let fd: number | undefined;
  try { fd = openSync(path, "a", 0o600); } catch { return undefined; }
  let bytes = 0;

  const rotate = (): void => {
    if (fd === undefined) return;
    closeSync(fd);
    renameSync(path, `${path}.1`);
    fd = openSync(path, "a", 0o600);
    bytes = 0;
  };

  return {
    path,
    write(level, message) {
      if (fd === undefined) return;
      try {
        const clean = redactLogText(message, secrets);
        const stamp = now().toISOString();
        const tag = level.toUpperCase().padEnd(5);
        const text = clean.split(/\r?\n/).map((line) => `${stamp} ${tag} ${line}`).join("\n") + "\n";
        const size = Buffer.byteLength(text);
        if (bytes > 0 && bytes + size > maxBytes) rotate();
        if (fd === undefined) return;
        writeSync(fd, text);
        bytes += size;
      } catch {
        try { if (fd !== undefined) closeSync(fd); } catch { /* ignore */ }
        fd = undefined;
      }
    },
    close() {
      if (fd === undefined) return;
      try { closeSync(fd); } catch { /* ignore */ }
      fd = undefined;
    },
  };
}
