/**
 * The pattern-scanner pre-pass: run each chosen scanner on the folder, without a shell and with a timeout, and turn its SARIF
 * into leads. A scanner that is missing, fails or times out is skipped with a note, except where `--rules` needs it.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { UsageError } from "./commands/output.js";
import { homeStateDir, parseSarif, scannerArguments, scannerById, scannerTakesRules, scrubSecretLead, type PrePassLeads } from "@0/engine/shared";

const exec = promisify(execFile);
const DEFAULT_TIMEOUT_SECONDS = 120;
/** Raises or lowers the time limit of every pre-pass scanner. The `--prepass-timeout` flag takes precedence. */
export const PREPASS_TIMEOUT_ENV = "ZERO_PREPASS_TIMEOUT_SECONDS";

/** A positive whole number of seconds, or undefined when the text is empty. Anything else is an error, so a typo is not silently ignored. */
export function parsePrepassTimeout(text: string | undefined, source: string): number | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  const seconds = Number(text);
  if (!Number.isInteger(seconds) || seconds < 1) throw new Error(`${source} must be a whole number of seconds, 1 or more (got ${JSON.stringify(text)}).`);
  return seconds;
}

/** The options `scan` hands the pre-pass beyond the folder and scanners, or undefined when there are none. A bad `--prepass-timeout` is a usage error. */
export function prePassExtras(options: { repoIgnores?: boolean; prepassTimeout?: string }, skipped?: PrePassSkip[]): { repoIgnores?: boolean; timeoutSeconds?: number; skipped?: PrePassSkip[] } | undefined {
  let timeoutSeconds: number | undefined;
  try { timeoutSeconds = parsePrepassTimeout(options.prepassTimeout, "--prepass-timeout"); } catch (error) { throw new UsageError((error as Error).message); }
  const extra = { ...(options.repoIgnores ? { repoIgnores: true } : {}), ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}), ...(skipped ? { skipped } : {}) };
  return Object.keys(extra).length ? extra : undefined;
}

/** A scanner that was left out of the run, and why. */
export interface PrePassSkip { id: string; reason: "timeout" | "missing" | "failed"; seconds?: number }

export interface PrePassIo {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Where "not installed" and "did not finish" notes go. */
  note?: (text: string) => void;
  /** Overrides every scanner's time limit (tests). */
  timeoutSeconds?: number;
  /** Receives one entry for every scanner that was left out, so the caller can say why nothing ran. */
  skipped?: PrePassSkip[];
  /**
   * The folder the scanners run in. Scanners read their own config from there too (Checkov's `.checkov.yaml` can load Python
   * checks), so by default they run in an empty scratch folder, and in this process's folder only with `repoIgnores`.
   */
  cwd?: string;
  /** When true, honors in-repo scanner config and ignore files (.gitleaks.toml, .trivyignore). Off by default. */
  repoIgnores?: boolean;
}

function tail(error: unknown): string {
  const text = String((error as { stderr?: string }).stderr || (error as Error).message || "");
  return text.replace(/[^\x20-\x7e\n]/g, "").trim().split("\n").slice(-4).join(" | ").slice(0, 500);
}

function scannerBinaryCandidates(command: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32" && !command.toLowerCase().endsWith(".exe")) {
    return [`${command}.exe`, command];
  }
  return [command];
}

/**
 * The executable a scanner runs as: the path its environment variable names, the copy next to `0`, or its name on PATH.
 * On Windows a bare name is never returned: it would be resolved against the current directory, which can be the scanned
 * repository, so it is looked up in the absolute PATH directories and the absolute path is returned.
 */
export function scannerBinary(spec: NonNullable<ReturnType<typeof scannerById>>, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const direct = [spec.pathEnv ? env[spec.pathEnv] : undefined, join(homeStateDir(), "bin", spec.command), spec.command].filter((value): value is string => !!value);
  const candidates = direct.flatMap((base) => scannerBinaryCandidates(base, platform));
  if (platform !== "win32") return candidates.find(candidate => candidate === spec.command || existsSync(candidate));
  const pathDirs = (env["PATH"] ?? "").split(delimiter).filter(dir => dir && isAbsolute(dir));
  for (const candidate of candidates) {
    const resolved = candidate.includes("/") || candidate.includes("\\") ? [candidate] : pathDirs.map(dir => join(dir, candidate));
    const found = resolved.find(file => existsSync(file));
    if (found) return found;
  }
  return undefined;
}

/** The first line a scanner prints for `--version`, or undefined when it cannot be asked. No shell; five seconds at most. */
export async function scannerVersion(id: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const spec = scannerById(id);
  const binary = spec ? scannerBinary(spec, env) : undefined;
  if (!binary) return undefined;
  try {
    const { stdout, stderr } = await exec(binary, ["--version"], { env, timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true });
    return (stdout || stderr).split("\n").map(line => line.trim()).find(Boolean)?.slice(0, 200);
  } catch { return undefined; }
}

export interface FoxguardStatus {
  installed: boolean;
  path?: string;
  version?: string;
  /** Against the SHA-256 the installer recorded in `.foxguard.sha256` beside the binary: no record means it was not put there by the installer. */
  checksum?: "matches" | "differs" | "no record";
}

/** Whether the foxguard scanner is installed, its version and whether it still matches the installer's checksum record. Offline and read-only. */
export async function foxguardStatus(env: NodeJS.ProcessEnv = process.env): Promise<FoxguardStatus> {
  const spec = scannerById("foxguard");
  const found = spec ? scannerBinary(spec, env) : undefined;
  // `scannerBinary` answers with the bare command when no copy exists at a known path, because the pre-pass lets the spawn look it up on PATH. Resolve it the same way here.
  const binary = found && !found.includes("/") && !found.includes("\\")
    ? (env["PATH"] ?? "").split(delimiter).filter(dir => dir && isAbsolute(dir)).map(dir => join(dir, found)).find(file => existsSync(file))
    : found;
  if (!binary || !existsSync(binary)) return { installed: false };
  const version = await scannerVersion("foxguard", env);
  let checksum: FoxguardStatus["checksum"] = "no record";
  try {
    const recorded = readFileSync(join(dirname(binary), ".foxguard.sha256"), "utf8").trim();
    if (recorded) checksum = recorded === createHash("sha256").update(readFileSync(binary)).digest("hex") ? "matches" : "differs";
  } catch { /* no readable record */ }
  return { installed: true, path: binary, ...(version ? { version } : {}), checksum };
}

export async function runPrePass(folder: string, scanners: string[], rules: string[] = [], io: PrePassIo = {}): Promise<PrePassLeads | undefined> {
  const env = io.env ?? process.env;
  const note = io.note ?? (() => undefined);
  const repoIgnores = Boolean(io.repoIgnores);
  const timeoutOverride = io.timeoutSeconds ?? parsePrepassTimeout(env[PREPASS_TIMEOUT_ENV], PREPASS_TIMEOUT_ENV);

  let scratch = "";
  let emptyConfig = "";
  let emptyIgnore = "";
  let gitleaksConfig = "";
  let emptyCwd: string | undefined;

  if (!repoIgnores) {
    scratch = mkdtempSync(join(tmpdir(), "0-prepass-isolation-"));
    emptyConfig = join(scratch, "empty");
    emptyIgnore = join(scratch, "empty");
    gitleaksConfig = join(scratch, "gitleaks.toml");
    writeFileSync(emptyConfig, "");
    writeFileSync(gitleaksConfig, 'title = "0 default gitleaks config"\n\n[extend]\nuseDefault = true\n');
    // 0 may have been started in the repository itself (`0 scan ./src` from its root): no scanner may pick its config up there.
    emptyCwd = join(scratch, "cwd");
    mkdirSync(emptyCwd);
  }
  const scannerCwd = io.cwd ?? emptyCwd;

  // Scanners that were not found. They are reported after the run: one line when none ran, else one line each.
  const absent: Array<NonNullable<ReturnType<typeof scannerById>>> = [];
  try {
    const lists = await Promise.all(scanners.map(async id => {
      const spec = scannerById(id);
      if (!spec) return undefined;
      const binary = scannerBinary(spec, env);
      const useRules = rules.length > 0 && scannerTakesRules(spec);
      const missing = () => {
        if (useRules) throw new Error(`--rules needs ${spec.id}, which is not installed.`);
        absent.push(spec);
        io.skipped?.push({ id: spec.id, reason: "missing" });
        return undefined;
      };
      if (!binary) return missing();
      const forced = repoIgnores ? undefined : spec.repoConfigFiles?.find(name => [folder, ...(scannerCwd ? [scannerCwd] : [])].some(dir => existsSync(join(dir, name))));
      if (forced) {
        note(`${spec.id} was skipped: it always reads ${forced} from the scanned folder and cannot be told not to. Pass --repo-ignores to run it anyway.`);
        return undefined;
      }
      const seconds = timeoutOverride ?? spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      // A scanner such as Checkov writes its SARIF to a file in a scratch folder, not to standard output.
      const out = spec.outputFile ? mkdtempSync(join(tmpdir(), "0-scanner-")) : "";
      const report = (): string | undefined => { if (!spec.outputFile) return undefined; try { return readFileSync(join(out, spec.outputFile), "utf8"); } catch { return undefined; } };
      try {
        let stdout: string;
        const isolationOptions = { repoIgnores, emptyConfig, emptyIgnore, gitleaksConfig };
        try { stdout = (await exec(binary, scannerArguments(spec, folder, useRules ? rules : undefined, out, isolationOptions), { env, cwd: scannerCwd, signal: io.signal, timeout: seconds * 1000, maxBuffer: 128 * 1024 * 1024, windowsHide: true })).stdout; if (spec.outputFile) stdout = report() ?? stdout; }
        // A scanner that exits non-zero because it found something still wrote its report.
        catch (error) {
          if (io.signal?.aborted) return undefined;
          const failure = error as { stdout?: string; killed?: boolean; signal?: string; code?: string };
          stdout = report() ?? failure.stdout ?? "";
          if (!stdout.trim().startsWith("{")) {
            if (failure.code === "ENOENT") return missing();
            if (failure.killed || failure.signal === "SIGTERM") {
              io.skipped?.push({ id: spec.id, reason: "timeout", seconds });
              note(`${spec.id} did not finish within ${seconds} seconds and was skipped. Raise the limit with --prepass-timeout <seconds> or ${PREPASS_TIMEOUT_ENV}.`);
              if (useRules) throw new Error(`${spec.id} did not finish within ${seconds} seconds.`);
              return undefined;
            }
            if (useRules) throw new Error(`${spec.id} could not run your rules: ${tail(error)}`);
            io.skipped?.push({ id: spec.id, reason: "failed" });
            note(`${spec.id} failed and was skipped: ${tail(error)}`);
            return undefined;
          }
        }
        const parsed = parseSarif(stdout, { tool: spec.id, roots: [folder] }).findings;
        const leads = spec.reportsSecrets ? parsed.map(scrubSecretLead) : parsed;
        return { tool: spec.id, leads: useRules ? leads.map(lead => ({ ...lead, ruleSource: "custom" as const })) : leads };
      } catch (error) {
        if (useRules) throw error;
        note(`${spec.id} output could not be read and was skipped: ${(error as Error).message}`);
        return undefined;
      } finally {
        if (out) rmSync(out, { recursive: true, force: true });
      }
    }));
    const ran = lists.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
    if (!ran.length && absent.length === scanners.length && absent.length > 0) {
      const hints = absent.filter(spec => spec.install).map(spec => `${spec.label}: ${spec.install}`);
      note(`No pattern scanner is installed, so the scan runs without leads.${hints.length ? ` Install one: ${hints.join("; ")}` : ""}`);
    } else for (const spec of absent) if (spec.install) note(`${spec.id} is not installed, so it was skipped. Install it: ${spec.install}`);
    if (!ran.length) return undefined;
    const leads = ran.flatMap(entry => entry.leads);
    return { tools: ran.map(entry => entry.tool), leads, total: leads.length };
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
  }
}

/** Why a pattern-scanner-only tier ran nothing: a scanner that timed out is not a scanner that is missing. */
export function prepassFailureMessage(tier: string, skipped: readonly PrePassSkip[]): string {
  const timedOut = skipped.filter(item => item.reason === "timeout");
  const lead = `Tier ${tier} runs the pattern scanners only, but none could run.`;
  if (timedOut.length) return `${lead} ${timedOut.map(item => `${item.id} timed out after ${item.seconds} s`).join(", ")}. Raise the limit with --prepass-timeout <seconds> or ZERO_PREPASS_TIMEOUT_SECONDS, or choose another tier.`;
  const failed = skipped.filter(item => item.reason === "failed");
  if (failed.length && failed.length === skipped.length) return `${lead} ${failed.map(item => item.id).join(", ")} failed to run (see the note above). Fix that or choose another tier.`;
  return `${lead} Install one (for example foxguard) or choose another tier.`;
}
