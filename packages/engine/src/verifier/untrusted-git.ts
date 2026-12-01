/**
 * Read a Git checkout without letting its own configuration run programs.
 *
 * A folder handed to 0 (an unpacked archive, a downloaded checkout, a scan target) can carry its own `.git/config`,
 * and Git runs commands that config names during ordinary read-only porcelain:
 *   - `core.fsmonitor` runs on every command that reads the index (`status`, `diff`, `ls-files`);
 *   - a `filter.<name>.clean` / `.process` driver runs whenever `status` or `diff` re-hashes a file, and
 *     `.smudge` runs on `checkout-index`. Which files use a driver is set by `.gitattributes` or by
 *     `.git/info/attributes`, which `GIT_ATTR_SOURCE` does not cover, so the drivers themselves are switched off.
 *
 * `-c` on the command line outranks every config file, so the arguments below win over the repository. Filter
 * drivers defined by the system or the user (Git LFS, for example) stay as they are: those files belong to the
 * person running 0, not to the folder. Anything defined in the repository (local or worktree scope, including files
 * it pulls in with `include.path`) is overridden with an empty command.
 */
import { execFileSync } from "node:child_process";

/** Overrides that apply to every checkout, whatever its config says. */
export const UNTRUSTED_GIT_BASE_CONFIG: readonly string[] = Object.freeze(["-c", "core.fsmonitor=false"]);

const DRIVER_KEYS = ["clean", "smudge", "process"] as const;
const REPOSITORY_SCOPES = new Set(["local", "worktree"]);

export class UntrustedGitConfigError extends Error {
  constructor(message: string) { super(message); this.name = "UntrustedGitConfigError"; }
}

/** Runs `git` with these arguments and returns stdout. Throws with `status` set when git exits non-zero. */
export type GitConfigReader = (args: string[]) => string;

const defaultReader: GitConfigReader = (args) => execFileSync("git", args, {
  encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
});

function readFilterKeys(repo: string, read: GitConfigReader, withScope: boolean): string {
  try {
    // Reading config runs nothing: it does not touch the index or any driver.
    return read(["-C", repo, ...UNTRUSTED_GIT_BASE_CONFIG, "config", "--null", ...(withScope ? ["--show-scope"] : []), "--name-only", "--get-regexp", "^filter\\."]);
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return ""; // no filter keys at all
    throw error;
  }
}

/** The driver names a `filter.<name>.<key>` listing defines, keeping only repository scopes when scopes are known. */
function driverNames(listing: string, withScope: boolean): Set<string> {
  const fields = listing.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const names = new Set<string>();
  const step = withScope ? 2 : 1;
  for (let i = 0; i + step - 1 < fields.length; i += step) {
    const scope = withScope ? fields[i]! : "local";
    const key = fields[i + step - 1]!;
    if (!REPOSITORY_SCOPES.has(scope)) continue;
    // section "filter", then the subsection (it may itself contain dots), then the variable.
    const last = key.lastIndexOf(".");
    if (!key.startsWith("filter.") || last <= "filter.".length) continue;
    names.add(key.slice("filter.".length, last));
  }
  return names;
}

/**
 * The `-c` arguments to put before any read-only Git command run in `repo`. Throws `UntrustedGitConfigError` when the
 * repository defines a filter driver that cannot be named on a command line, so the caller can skip Git instead of
 * running it with the driver live.
 */
export function untrustedGitConfig(repo: string, read: GitConfigReader = defaultReader): string[] {
  let withScope = true;
  let listing: string;
  try { listing = readFilterKeys(repo, read, true); }
  catch (error) {
    // `--show-scope` is Git 2.26+. On an older Git every filter driver is switched off, the user's own included.
    if ((error as { status?: unknown }).status !== 129) throw error;
    withScope = false;
    listing = readFilterKeys(repo, read, false);
  }
  const args = [...UNTRUSTED_GIT_BASE_CONFIG];
  for (const name of driverNames(listing, withScope)) {
    // `-c key=value` splits at the first "=", and a newline cannot be passed through GIT_CONFIG_PARAMETERS intact.
    if (/[=\n\r\0]/.test(name)) throw new UntrustedGitConfigError("The repository defines a Git filter driver whose name cannot be overridden safely.");
    for (const key of DRIVER_KEYS) args.push("-c", `filter.${name}.${key}=`);
    args.push("-c", `filter.${name}.required=false`);
  }
  return args;
}

/**
 * Overrides for commands that write to the checkout or reach a remote (`worktree add`, `add`, `commit`, `push`, `fetch`):
 * no hooks run, a repository's `core.sshCommand` is replaced by plain `ssh`, and the `ext::` transport (which runs the
 * command in the remote URL) stays off even when the repository sets `protocol.allow=always`. `GIT_SSH_COMMAND` in the
 * environment still decides the ssh command, because Git ranks it above config.
 */
export const UNTRUSTED_GIT_ACTION_CONFIG: readonly string[] = Object.freeze(["-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=ssh", "-c", "protocol.ext.allow=never"]);

/**
 * Single-valued keys that name a program Git runs during `commit`, `push` or `fetch`, with the value Git uses when none is
 * set. A repository value is replaced by the user's own (system, global) value, else by this default:
 *   - `gpg.*program` signs a commit when `commit.gpgSign` is on (which the repository can also turn on);
 *   - `gpg.ssh.defaultKeyCommand` runs to find the signing key;
 *   - `core.askPass` runs to ask for a credential.
 * `remote.<name>.receivepack` / `.uploadpack` (the far end of a push or fetch over a local path) cannot be overridden this
 * way: Git keeps the FIRST value it reads and only warns about later ones, so a repository that sets them is refused.
 * `core.gitProxy` is refused for the same reason. Blanking it through `GIT_PROXY_COMMAND` would work, but it also
 * switches off a proxy the user set in their own global config, so only a repository-scope value is refused.
 */
const PROGRAM_DEFAULTS: Readonly<Record<string, string>> = {
  "gpg.program": "gpg", "gpg.openpgp.program": "gpg", "gpg.x509.program": "gpgsm", "gpg.ssh.program": "ssh-keygen",
  "gpg.ssh.defaultkeycommand": "", "core.askpass": "",
};
const PACK_PROGRAM = /^remote\..+\.(receivepack|uploadpack)$/;
/** Program Git runs to reach a `git://` remote (also through `url.<x>.insteadOf`). First value wins, so `-c` cannot replace it. */
const GIT_PROXY = "core.gitproxy";
const CREDENTIAL_HELPER = /^credential\.(?:.+\.)?helper$/;
const ACTION_KEYS_REGEXP = "^(gpg\\.|core\\.askpass$|core\\.gitproxy$|remote\\..*\\.(receivepack|uploadpack)$|credential\\.)";

function readActionKeys(repo: string, read: GitConfigReader, withScope: boolean): string {
  try {
    return read(["-C", repo, ...UNTRUSTED_GIT_BASE_CONFIG, "config", "--null", ...(withScope ? ["--show-scope"] : []), "--get-regexp", ACTION_KEYS_REGEXP]);
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return "";
    throw error;
  }
}

/**
 * The `-c` arguments that take the program-naming keys above away from the repository. A credential helper list is
 * reset and refilled with the user's own helpers, in order, so their sign-in keeps working and the repository's
 * `!command` helper never runs (Git calls every helper on a successful push to store the credential).
 */
function actionProgramOverrides(repo: string, read: GitConfigReader): string[] {
  let withScope = true;
  let listing: string;
  try { listing = readActionKeys(repo, read, true); }
  catch (error) {
    if ((error as { status?: unknown }).status !== 129) throw error;
    withScope = false;
    listing = readActionKeys(repo, read, false);
  }
  const fields = listing.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries = new Map<string, Array<{ repository: boolean; value: string }>>();
  const step = withScope ? 2 : 1;
  for (let i = 0; i + step - 1 < fields.length; i += step) {
    const scope = withScope ? fields[i]! : "local";
    const entry = fields[i + step - 1]!;
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? "" : entry.slice(newline + 1);
    if (!(key in PROGRAM_DEFAULTS) && !PACK_PROGRAM.test(key) && key !== GIT_PROXY && !CREDENTIAL_HELPER.test(key)) continue;
    const list = entries.get(key) ?? [];
    list.push({ repository: REPOSITORY_SCOPES.has(scope), value });
    entries.set(key, list);
  }
  const args: string[] = [];
  for (const [key, list] of entries) {
    if (!list.some(item => item.repository)) continue;
    if (/[=\n\r\0]/.test(key)) throw new UntrustedGitConfigError(`The repository sets ${key.split(/[=\n\r\0]/)[0]} in a form that cannot be overridden safely.`);
    const own = list.filter(item => !item.repository).map(item => item.value);
    if (own.some(value => /[\n\r\0]/.test(value))) throw new UntrustedGitConfigError(`Your own ${key} setting cannot be passed on the command line.`);
    if (PACK_PROGRAM.test(key)) throw new UntrustedGitConfigError(`The repository sets ${key.replace(/^remote\.(.*)\.(receivepack|uploadpack)$/, "remote.<name>.$2")}, a program Git would run on push or fetch that cannot be overridden; remove it to let 0 push or fetch here.`);
    if (key === GIT_PROXY) throw new UntrustedGitConfigError("The repository sets core.gitProxy, a program Git would run to reach a git:// remote that cannot be overridden (Git keeps the first value, and GIT_PROXY_COMMAND would also switch off your own); remove it to let 0 push or fetch here.");
    if (CREDENTIAL_HELPER.test(key)) {
      args.push("-c", `${key}=`);
      for (const value of own) if (value !== "") args.push("-c", `${key}=${value}`);
      continue;
    }
    args.push("-c", `${key}=${own.at(-1) ?? PROGRAM_DEFAULTS[key]!}`);
  }
  return args;
}

/**
 * `untrustedGitConfig` plus the action overrides, including the programs the repository names for signing and credentials.
 * Throws `UntrustedGitConfigError` when the repository names a remote pack program, which no `-c` can take away.
 */
export function untrustedGitActionConfig(repo: string, read: GitConfigReader = defaultReader): string[] {
  return [...untrustedGitConfig(repo, read), ...UNTRUSTED_GIT_ACTION_CONFIG, ...actionProgramOverrides(repo, read)];
}

/**
 * The same overrides as `untrustedGitActionConfig`, as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`
 * environment variables (Git 2.31+, command-line rank like `-c`). For programs that run `git` themselves, such as `gh`,
 * in a checkout the caller does not trust. Entries already in `base` are kept and the guard's are added after them.
 */
export function untrustedGitEnv(repo: string, base: NodeJS.ProcessEnv = process.env, read: GitConfigReader = defaultReader): NodeJS.ProcessEnv {
  const args = untrustedGitActionConfig(repo, read);
  const env: NodeJS.ProcessEnv = { ...base };
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  for (let i = 0; i + 1 < args.length; i += 2) {
    const pair = args[i + 1]!;
    const eq = pair.indexOf("=");
    env[`GIT_CONFIG_KEY_${index}`] = pair.slice(0, eq);
    env[`GIT_CONFIG_VALUE_${index}`] = pair.slice(eq + 1);
    index++;
  }
  env.GIT_CONFIG_COUNT = String(index);
  return env;
}
