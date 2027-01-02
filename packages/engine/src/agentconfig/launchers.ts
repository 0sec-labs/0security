/**
 * Finds commands that fetch code which can change between runs: npx, bunx, pnpm dlx, yarn dlx, uvx, pipx run, docker run, dnx,
 * go run package@version, and
 * a download piped into a shell. The command is split into words and compared with patterns. Nothing is run or looked up.
 */
export interface LauncherIssue { launcher: string; spec: string; reason: string; severity: "medium" | "high" }

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const EXACT_PY = /^==\s*\d+(?:\.\d+)*(?:[a-z]+\d*|\.post\d+|\.dev\d+)?$/i;
const SHELLS = /^(?:ba|z|da|k|c)?sh$|^pwsh$|^powershell$/;

/**
 * The index of the `)` that closes the `(` at `open`, skipping quoted text and nested `$(...)`, or the end of the text when it
 * is not closed. Nesting past 50 levels is treated as not closed.
 */
function closing(text: string, open: number, depth = 0): number {
  if (depth > 50) return text.length;
  for (let k = open + 1; k < text.length; k++) {
    const ch = text[k]!;
    if (ch === "'") { const end = text.indexOf("'", k + 1); if (end < 0) return text.length; k = end; }
    else if (ch === "\"") {
      for (k++; k < text.length && text[k] !== "\""; k++) {
        if (text[k] === "\\") k++;
        else if (text[k] === "$" && text[k + 1] === "(") k = closing(text, k + 1, depth + 1);
      }
    } else if (ch === "(") k = closing(text, k, depth + 1);
    else if (ch === ")") return k;
  }
  return text.length;
}

interface ShellWord {
  value: string;
  outer: string;
  substitutions: string[];
  hasLiteralSubstitution: boolean;
}

export function words(command: string): string[] {
  return shellWords(command).map(word => word.value);
}

/**
 * Splits on spaces, keeping quoted parts together and breaking at shell separators, so `sh -c "npx -y x && ls"` yields words
 * and separators. A `$(...)` stays inside its word, so `-e NAME="$(basename "$(pwd)")"` is one word, and a redirection such as
 * `>/dev/null`, `2>&1` or `> out.log` at the start of a word is dropped, since it is neither a command nor an argument.
 */
function shellWords(command: string): ShellWord[] {
  const out: ShellWord[] = [];
  let value = "", outer = "", quote = "", quoted = false, hasLiteralSubstitution = false;
  let substitutions: string[] = [];
  const append = (text: string): void => { value += text; outer += text; };
  const push = (): void => {
    if (value) out.push({ value, outer, substitutions, hasLiteralSubstitution });
    value = ""; outer = ""; quoted = false; hasLiteralSubstitution = false; substitutions = [];
  };
  const substitution = (i: number): number => {
    const end = closing(command, i + 1);
    const word = command.slice(i, end + 1);
    if (command[i] === "$") {
      value += word;
      outer += "$_";
      substitutions.push(command.slice(i + 2, end));
    } else {
      append(word);
    }
    return end;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      else if (quote === "\"" && ch === "$" && command[i + 1] === "(") i = substitution(i);
      else {
        if (quote === "'" && ch === "$" && command[i + 1] === "(") hasLiteralSubstitution = true;
        append(ch);
      }
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; quoted = true; continue; }
    if (/\s/.test(ch)) { push(); continue; }
    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") { i = substitution(i); continue; }
    // A redirection starts a word, or follows a file descriptor number (2>). Inside a word, as in ruff>=0.8 from an args array, > is text.
    if ((ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) && !quoted && /^\d*$/.test(value)) { i = redirection(command, i) - 1; value = ""; outer = ""; continue; }
    if (ch === "|" || ch === ";" || ch === "&" || ch === "(" || ch === ")") { push(); append(ch); push(); continue; }
    append(ch);
  }
  push();
  return out;
}

/** The index just past a redirection that starts at `start`: the operator (`>`, `>>`, `<`, `&>`, `>&`, `>|`) and its target. */
function redirection(command: string, start: number): number {
  let j = start + 1;
  if (command[start] === "&") j++;
  if (command[j] === command[start] || command[j] === "|") j++;
  if (command[j] === "&") { j++; while (j < command.length && /[\d-]/.test(command[j]!)) j++; return j; }
  while (j < command.length && /[ \t]/.test(command[j]!)) j++;
  for (; j < command.length; j++) {
    const ch = command[j]!;
    if (/\s/.test(ch) || ch === "|" || ch === ";" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") break;
    if (ch === "\"" || ch === "'") { const end = command.indexOf(ch, j + 1); if (end < 0) return command.length; j = end; }
    else if (ch === "$" && command[j + 1] === "(") j = closing(command, j + 1);
  }
  return j;
}

const base = (word: string): string => (word.split(/[\\/]/).pop() ?? word).replace(/\.(?:cmd|exe|bat)$/i, "");

function npmSpec(rest: string[], flagsWithValue: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "|" || word === ";" || word === "&" || word === "(" || word === ")") return undefined;
    if (word === "-p" || word === "--package") return rest[i + 1];
    if (word.startsWith("--package=")) return word.slice(10);
    if (flagsWithValue.includes(word)) { i++; continue; }
    if (word.startsWith("-")) continue;
    return word;
  }
  return undefined;
}

/**
 * An archive of one commit, which cannot change: GitHub's /archive/<sha>.tar.gz or .zip and codeload.github.com/.../<sha>,
 * GitLab's /-/archive/<sha>/<name>.tar.gz (or .tar.bz2, .tar, .zip), and Bitbucket's /get/<sha>.tar.gz, with a full 40-character commit id. A tag or branch archive
 * (/archive/refs/tags/v1.tar.gz) is not one.
 */
const COMMIT_ARCHIVE = /^https:\/\/(?:github\.com\/[^/?#]+\/[^/?#]+\/archive\/[0-9a-f]{40}\.(?:tar\.gz|zip)|codeload\.github\.com\/[^/?#]+\/[^/?#]+\/(?:tar\.gz|zip|legacy\.tar\.gz|legacy\.zip)\/[0-9a-f]{40}|gitlab\.com\/(?:[^/?#]+\/)+-\/archive\/[0-9a-f]{40}\/[^/?#]+\.(?:tar\.gz|tar\.bz2|tar|zip)|bitbucket\.org\/[^/?#]+\/[^/?#]+\/get\/[0-9a-f]{40}\.(?:tar\.gz|tar\.bz2|zip))(?:#[^\s]*)?$/i;

// Variables that the tools document as folders: Claude Code's plugin and project folders, VS Code's and Cursor's
// ${workspaceFolder}, and the home and working folders. Claude Code also writes ${CLAUDE_PROJECT_DIR:-.}, whose default
// is used when the variable is unset, so the default has to be a local path too.
const FOLDER_VARIABLE = /^(?:\$\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR|workspaceFolder|HOME|PWD)(?::-([^}]*))?\}|\$(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR|HOME|PWD))(?:[\\/]|$)/;

/** A folder or file on this machine, which a launcher installs from as it is rather than fetching a release. */
function localPath(spec: string): boolean {
  if (spec === "." || spec === ".." || /^(?:\.{0,2}[\\/]|~[\\/]|file:|[a-zA-Z]:[\\/])/.test(spec)) return true;
  const variable = FOLDER_VARIABLE.exec(spec);
  return variable !== null && (variable[1] === undefined || localPath(variable[1]));
}

function npmPinned(spec: string): string | undefined {
  if (localPath(spec)) return undefined; // a local path is not fetched
  if (/^(?:git\+|github:|gitlab:|bitbucket:|https?:|git:)/.test(spec) || /^[\w.-]+\/[\w.-]+(?:#|$)/.test(spec)) return /#[0-9a-f]{40}$/i.test(spec) || COMMIT_ARCHIVE.test(spec) ? undefined : "a git or URL source that is not pinned to a commit";
  const at = spec.lastIndexOf("@");
  if (at <= 0) return "no version, so the newest release runs";
  const version = spec.slice(at + 1);
  return EXACT_SEMVER.test(version) ? undefined : version === "latest" ? "the tag latest, so the newest release runs" : `version "${version}" is not an exact version`;
}

/**
 * Options of uvx (uv tool run) and pipx run that take a value as the next word, so the value is not the package:
 * every option the uv CLI reference lists with a value for uv tool run, and those pipx's own parser gives pipx run.
 * https://docs.astral.sh/uv/reference/cli/#uv-tool-run, https://github.com/pypa/pipx/blob/main/src/pipx/main.py (_add_run)
 */
const PYTHON_VALUE_OPTIONS = new Set([
  "--allow-insecure-host", "--trusted-host", "--build-constraints", "--build-constraint", "-b", "--cache-dir", "--color", "--config-file",
  "--config-setting", "--config-settings", "-C", "--config-settings-package", "--constraints", "--constraint", "-c", "--default-index",
  "--directory", "--env-file", "--exclude-newer", "--exclude-newer-package", "--extra-index-url", "--find-links", "-f", "--fork-strategy",
  "--index", "--index-strategy", "--index-url", "-i", "--keyring-provider", "--link-mode", "--no-binary-package", "--no-build-isolation-package",
  "--no-build-package", "--no-sources-package", "--overrides", "--override", "--prerelease", "--prerelease-package", "--project", "--python", "-p",
  "--python-platform", "--refresh-package", "--reinstall-package", "--resolution", "--tls-ca-store", "--torch-backend", "--upgrade-group",
  "--upgrade-package", "-P", "--with", "-w", "--with-editable", "--with-requirements",
  "--fetch-python", "--pip-args", "--cooldown", "--backend", "--python-args",
]);

function pythonSpec(rest: string[], fromFlags: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "|" || word === ";" || word === "&") return undefined;
    const flag = fromFlags.find(name => word === name || word.startsWith(`${name}=`));
    if (flag) return word.includes("=") && word.startsWith(`${flag}=`) ? word.slice(flag.length + 1) : rest[i + 1];
    if (word.startsWith("-")) { if (PYTHON_VALUE_OPTIONS.has(word)) i++; continue; }
    return word;
  }
  return undefined;
}

function pythonPinned(spec: string): string | undefined {
  if (localPath(spec)) return undefined; // a local path is not fetched
  if (/^(?:git\+|https?:)/.test(spec)) return /@[0-9a-f]{40}(?:#|$)/i.test(spec) || COMMIT_ARCHIVE.test(spec) ? undefined : "a git or URL source that is not pinned to a commit";
  const eq = /(==[^\s,;]+)$/.exec(spec.replace(/\[[^\]]*\]/, ""));
  if (eq && EXACT_PY.test(eq[1]!)) return undefined;
  const at = /@([^\s]+)$/.exec(spec);
  if (at && /^\d+(?:\.\d+)*$/.test(at[1]!)) return undefined;
  return at?.[1] === "latest" ? "the tag latest, so the newest release runs" : "no exact version (use package==1.2.3)";
}

function dockerImage(rest: string[]): string | undefined {
  const flat = new Set(["-i", "-t", "-it", "-ti", "-d", "--rm", "--init", "--privileged", "--read-only", "--interactive", "--tty", "--detach", "--sig-proxy", "--no-healthcheck", "--oom-kill-disable", "-P", "--publish-all", "-q", "--quiet"]);
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "|" || word === ";" || word === "&") return undefined;
    if (word === "--") return rest[i + 1]; // docker run -- image
    if (word.startsWith("-")) { if (!word.includes("=") && !flat.has(word) && !/^-[itdPq]+$/.test(word)) i++; continue; }
    return word;
  }
  return undefined;
}

function dockerPinned(image: string): string | undefined {
  if (image.includes("@sha256:")) return undefined;
  const last = image.split("/").pop()!;
  const colon = last.indexOf(":");
  if (colon < 0) return "no tag, so the tag latest is used";
  return last.slice(colon + 1) === "latest" ? "the tag latest" : undefined;
}

/** The index of `sub` in `rest` when only flags come before it (and the values of the flags that take one), else -1. */
function afterFlags(rest: string[], sub: readonly string[], flagsWithValue: readonly string[]): number {
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (sub.includes(word)) return i;
    if (!word.startsWith("-")) return -1;
    if (flagsWithValue.includes(word)) i++;
  }
  return -1;
}

// pnpm and yarn options that take a value before dlx.
const DLX_VALUE = ["--dir", "-C", "--cwd", "--filter", "-F", "--reporter", "--package", "-p", "--store-dir", "--cache-dir", "--virtual-store-dir", "--modules-dir", "--registry"];

// Docker and Podman global options that take a value (docker --context x run ...).
const DOCKER_GLOBAL_VALUE = ["-c", "--context", "-H", "--host", "--config", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey", "--url", "--connection", "--root", "--runroot",
  "--storage-driver", "--storage-opt", "--cgroup-manager", "--runtime", "--events-backend", "--tmpdir", "--identity", "--network-config-dir", "--module", "--imagestore"];

// .NET tool exec options that take a value; NuGet versions are exact when they have no range brackets or wildcards.
const DNX_VALUE = ["--add-source", "--configfile", "-a", "--arch", "--framework", "--source", "--version", "-v", "--verbosity"];
const EXACT_NUGET = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function dnxPinned(rest: string[]): { spec: string; why?: string } | undefined {
  let spec: string | undefined, version: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "|" || word === ";" || word === "&" || word === "(" || word === ")" || word === "--") break; // after --, arguments go to the tool
    if (word === "--version") { version = rest[i + 1]; i++; continue; }
    if (word.startsWith("--version=")) { version = word.slice(10); continue; }
    if (DNX_VALUE.includes(word)) { i++; continue; }
    if (word.startsWith("-")) continue;
    if (!spec) spec = word;
  }
  if (!spec) return undefined;
  const at = spec.indexOf("@");
  const wanted = at > 0 ? spec.slice(at + 1) : version;
  // [1.2.3] and [1.2.3,1.2.3] are the exact version 1.2.3.
  const range = wanted ? /^\[\s*([^,\]\s]+)\s*(?:,\s*([^\]\s]+)\s*)?\]$/.exec(wanted) : null;
  const exact = range ? (range[2] === undefined || range[2] === range[1] ? range[1]! : "") : wanted;
  if (exact && EXACT_NUGET.test(exact)) return { spec };
  return { spec, why: wanted ? "a version range, so a later release can run" : "no exact version, so a later release from the feed can run (use Package@1.2.3)" };
}

// go run flags that take a value as the next word (go run -tags x pkg@v1).
const GO_VALUE = ["-C", "-exec", "-mod", "-modfile", "-tags", "-ldflags", "-gcflags", "-asmflags", "-gccgoflags", "-p", "-pkgdir", "-overlay", "-toolexec", "-o", "-pgo",
  "-buildmode", "-compiler", "-installsuffix", "-covermode", "-coverpkg"];

function goRunSpec(rest: string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === "|" || word === ";" || word === "&" || word === "(" || word === ")") return undefined;
    const flag = word.startsWith("--") ? word.slice(1) : word; // Go accepts -flag and --flag
    if (GO_VALUE.includes(flag)) { i++; continue; }
    // A module path has no "=" (the part after @ may, as in @>=v1.2.3), unlike -X name=value in -ldflags.
    if (word.startsWith("-") || word.split("@")[0]!.includes("=")) continue;
    return word;
  }
  return undefined;
}

function shellScriptArgument(words: readonly string[], index: number): boolean {
  if (!/^-(?:[a-z]*c[a-z]*|command)$/i.test(words[index - 1] ?? "")) return false;
  let program = index - 2;
  while (program >= 0 && words[program]!.startsWith("-")) program--;
  return SHELLS.test(base(words[program] ?? "").toLowerCase());
}

/** Every launcher problem in one command (the program and its arguments joined). */
export function launcherIssues(command: string, depth = 0): LauncherIssue[] {
  const found: LauncherIssue[] = [];
  if (depth > 3) return found;
  const tokens = shellWords(command.slice(0, 4000));
  const ws = tokens.map(word => word.value);
  for (let i = 0; i < tokens.length; i++) {
    const { outer, substitutions: inner, hasLiteralSubstitution } = tokens[i]!;
    for (const sub of inner) found.push(...launcherIssues(sub, depth + 1));
    if (outer.length > 1 && /[\s|;&]/.test(outer)) {
      // A quoted script is parsed again by the shell. An ordinary single-quoted argument stays literal.
      if (!hasLiteralSubstitution || shellScriptArgument(ws, i)) found.push(...launcherIssues(outer, depth + 1));
      continue;
    }
    // A launcher picked at run time, as in $(command -v bunx >/dev/null && echo bunx || echo npx -y) pkg: the package after it is fetched.
    const picked = inner.length === 1 && outer === "$_" ? /\becho\s+(npx|bunx)\b/.exec(inner[0]!)?.[1] : undefined;
    if (picked) {
      const spec = npmSpec(ws.slice(i + 1), []); const why = spec ? npmPinned(spec) : undefined;
      if (spec && why) found.push({ launcher: picked, spec, reason: why, severity: "medium" });
      continue;
    }
    const word = base(ws[i]!).toLowerCase();
    const rest = ws.slice(i + 1);
    const issue = (launcher: string, spec: string, reason: string, severity: "medium" | "high" = "medium"): void => { found.push({ launcher, spec, reason, severity }); };
    if (word === "npx" || word === "bunx") {
      const spec = npmSpec(rest, ["--registry", "-c", "--call", "--cache", "--userconfig"]);
      const why = spec ? npmPinned(spec) : undefined;
      if (spec && why) issue(word, spec, why);
    } else if ((word === "pnpm" || word === "yarn") && afterFlags(rest, ["dlx"], DLX_VALUE) >= 0) {
      // pnpm --package=x dlx cmd: the package named before dlx is the one fetched.
      const dlx = afterFlags(rest, ["dlx"], DLX_VALUE);
      const packages: string[] = [];
      for (let k = 0; k < dlx; k++) {
        const item = rest[k]!;
        if ((item === "--package" || item === "-p") && rest[k + 1]) packages.push(rest[++k]!);
        else if (item.startsWith("--package=")) packages.push(item.slice(10));
      }
      const afterDlx = rest.slice(dlx + 1);
      for (let k = 0; k < afterDlx.length; k++) {
        const item = afterDlx[k]!;
        if (item === "|" || item === ";" || item === "&" || item === "(" || item === ")") break;
        if ((item === "--package" || item === "-p") && afterDlx[k + 1]) { packages.push(afterDlx[++k]!); continue; }
        if (item.startsWith("--package=")) { packages.push(item.slice(10)); continue; }
        if (!item.startsWith("-")) {
          if (packages.length === 0) packages.push(item);
          break;
        }
        if (DLX_VALUE.includes(item)) k++;
      }
      const bad = packages.map(spec => ({ spec, why: npmPinned(spec) })).find(item => item.why);
      if (bad?.why) issue(`${word} dlx`, bad.spec, bad.why);
    } else if (word === "npm" && (rest[0] === "exec" || rest[0] === "x")) {
      const spec = npmSpec(rest.slice(1), ["--registry"]); const why = spec ? npmPinned(spec) : undefined;
      if (spec && why) issue("npm exec", spec, why);
    } else if (word === "bun" && rest[0] === "x") {
      const spec = npmSpec(rest.slice(1), []); const why = spec ? npmPinned(spec) : undefined;
      if (spec && why) issue("bun x", spec, why);
    } else if (word === "uvx" || (word === "uv" && rest[0] === "tool" && rest[1] === "run")) {
      const spec = pythonSpec(word === "uvx" ? rest : rest.slice(2), ["--from"]); const why = spec ? pythonPinned(spec) : undefined;
      if (spec && why) issue(word === "uvx" ? "uvx" : "uv tool run", spec, why);
    } else if (word === "pipx" && rest[0] === "run") {
      const spec = pythonSpec(rest.slice(1), ["--spec"]); const why = spec ? pythonPinned(spec) : undefined;
      if (spec && why) issue("pipx run", spec, why);
    } else if (word === "docker" || word === "podman") {
      // docker run, docker container run, and either with global options first (docker --context x run).
      let run = afterFlags(rest, ["run", "container"], DOCKER_GLOBAL_VALUE);
      if (run >= 0 && rest[run] === "container") run = rest[run + 1] === "run" ? run + 1 : -1;
      if (run >= 0) {
        const image = dockerImage(rest.slice(run + 1)); const why = image ? dockerPinned(image) : undefined;
        if (image && why) issue(`${word} run`, image, why);
      }
    } else if ((word === "dnx" && base(ws[i - 1] ?? "").toLowerCase() !== "dotnet") || (word === "dotnet" && ((rest[0] === "tool" && rest[1] === "exec") || rest[0] === "dnx"))) {
      const found2 = dnxPinned(word === "dnx" ? rest : rest.slice(rest[0] === "dnx" ? 1 : 2));
      if (found2?.why) issue(word === "dnx" ? "dnx" : rest[0] === "dnx" ? "dotnet dnx" : "dotnet tool exec", found2.spec, found2.why);
    } else if (word === "go" && afterFlags(rest, ["run"], ["-C"]) >= 0) {
      // A remote package with a version suffix is fetched by that query. A semantic version (or a pseudo-version, which names a
      // commit) is checked against the checksum database unless GOSUMDB, GONOSUMDB or GOPRIVATE turn that off; latest, a branch
      // or a bare hash prefix can change what runs.
      const spec = goRunSpec(rest.slice(afterFlags(rest, ["run"], ["-C"]) + 1)); const at = spec ? spec.lastIndexOf("@") : -1;
      if (spec && at > 0 && !/^(?:\.{1,2}\/|\/)/.test(spec) && !/\.go$/i.test(spec)) {
        const version = spec.slice(at + 1);
        if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version))
          issue("go run", spec, version === "latest" ? "the version latest, so the newest release runs" : "a branch or query, not an exact version (use package@v1.2.3)");
      }
    } else if (word === "curl" || word === "wget") {
      let j = i + 1;
      while (j < ws.length && ws[j] !== "|" && ws[j] !== ";" && ws[j] !== "&") j++;
      if (ws[j] === "|") {
        let k = j + 1;
        if (base(ws[k] ?? "") === "sudo") k++;
        if (SHELLS.test(base(ws[k] ?? "").toLowerCase())) issue(`${word} | ${base(ws[k]!)}`, word, "a download is run as a script without being reviewed", "high");
      }
    }
    // bash <(curl ...) and sh -c "$(curl ...)" forms
    if (SHELLS.test(word) && /(?:<\(|\$\()\s*(?:curl|wget)\b/.test(command) && !found.some(item => item.severity === "high")) issue(word, word, "a download is run as a script without being reviewed", "high");
  }
  return found;
}

/** The first issue in a program and its arguments, as a short sentence; used by the SBOM inventory. */
export function unpinnedLauncher(parts: readonly string[]): string | undefined {
  const issue = launcherIssues(parts.join(" "))[0];
  return issue ? `${issue.launcher} ${issue.spec}: ${issue.reason}` : undefined;
}
