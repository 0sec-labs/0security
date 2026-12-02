// Scanner adapters. Each one takes a prepared target and returns normalised findings plus what the run cost.
//   run(target, ctx) -> { findings, seconds, status, tool: {name, version, ...}, tokens?, costUsd?, notes? }
// target: { dataset, unit, folder (source to read), language, javaBuild? }
// Nothing here reads a credential: the model tier gets the *location* of the operator's login file, as the other
// harnesses do, and runs with a fresh HOME.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defaultCli, isolatedEnv, repoRoot, run } from "../lib.mjs";
import { readMetrics, sessionTotals } from "../code-index/run.mjs";
import { SEMGREP_RULES, here, pinnedClone, cacheDir, owaspDir } from "./datasets.mjs";
import { fromSarif, fromZeroReport, readFindingsFile, relativeTo } from "./normalize.mjs";

// The model tier is pinned. Anything else fails the run: no silent fallback (decision recorded in the design doc).
export const MODEL = { provider: "chatgpt-codex", model: "gpt-6-luna" };

export const JAVA17 = process.env.BENCH_JAVA17_HOME ?? "/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home";
const javaBin = (name) => (existsSync(join(JAVA17, "bin", name)) ? join(JAVA17, "bin", name) : name);

function exec(command, args, { cwd, env, timeoutSeconds, stdoutFile }) {
  return new Promise((resolveP) => {
    // stdoutFile: write stdout straight to a file (a SARIF can be tens of MB; the in-memory copy is capped).
    const fd = stdoutFile ? openSync(stdoutFile, "w") : undefined;
    const child = spawn(command, args, { env, cwd, stdio: ["ignore", fd ?? "pipe", "pipe"] });
    if (fd !== undefined) child.on("close", () => closeSync(fd));
    let out = "", err = "", timedOut = false;
    child.stdout?.on("data", (d) => { out += d; if (out.length > 4e6) out = out.slice(-2e6); });
    child.stderr.on("data", (d) => { err += d; if (err.length > 4e6) err = err.slice(-2e6); });
    const t = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutSeconds * 1000);
    child.on("close", (code) => { clearTimeout(t); resolveP({ status: code ?? 1, stdout: out, stderr: err, timedOut }); });
    child.on("error", (e) => { clearTimeout(t); resolveP({ status: 127, stdout: out, stderr: String(e), timedOut }); });
  });
}

const version = (cmd, args = ["--version"]) => run(cmd, args).stdout.trim().split("\n").filter((l) => /\d/.test(l))[0] ?? "unknown";
const scratch = (p) => mkdtempSync(join(tmpdir(), `0-cmp-${p}-`));

// ---- foxguard (ours, scanner only) ----------------------------------------------------------------------------------
export function foxguardPath() {
  return [process.env.ZERO_FOXGUARD_PATH, join(repoRoot, "target/foxguard-bin/foxguard"), join(repoRoot, "target/release/foxguard")].filter(Boolean).find((c) => existsSync(c));
}

const foxguard = {
  id: "foxguard",
  label: "Foxguard (ours, scanner only)",
  languages: ["java", "typescript", "javascript", "python"],
  available() { return foxguardPath() ? null : "foxguard is not built: run scripts/build-foxguard.sh"; },
  async run(target, ctx) {
    const bin = foxguardPath();
    const out = join(scratch("fg"), "out.sarif");
    const started = Date.now();
    // cwd is a scratch folder so no repository config is picked up; the folder is passed explicitly.
    const p = await exec(bin, ["--format", "sarif", target.folder], { cwd: scratch("fgcwd"), env: process.env, timeoutSeconds: ctx.timeoutSeconds, stdoutFile: out });
    const seconds = (Date.now() - started) / 1000;
    // Exit 1 means "findings found"; only a missing or unreadable SARIF is a failure.
    let sarif; try { sarif = JSON.parse(readFileSync(out, "utf8")); } catch { /* below */ }
    if (!sarif) return { status: `failed (exit ${p.status}${p.timedOut ? ", timed out" : ""})`, findings: [], seconds, tool: { name: "foxguard", version: version(bin) }, notes: p.stderr.slice(-300) };
    return { status: "complete", findings: relativeTo(fromSarif(sarif), target.folder), seconds, tool: { name: "foxguard", version: version(bin), command: "foxguard --format sarif <folder>", rules: "built-in, from this repository" } };
  },
};

// ---- Semgrep with a pinned public ruleset ---------------------------------------------------------------------------
const semgrep = {
  id: "semgrep",
  label: "Semgrep CE + semgrep-rules (pinned)",
  languages: ["java", "typescript", "javascript", "python"],
  available() { return run("semgrep", ["--version"]).status === 0 ? null : "semgrep is not installed (brew install semgrep)"; },
  async run(target, ctx) {
    const rules = pinnedClone("semgrep-rules", SEMGREP_RULES.repo, SEMGREP_RULES.sha);
    const dirs = { java: ["java"], typescript: ["typescript", "javascript"], javascript: ["javascript"], python: ["python"] }[target.language] ?? ["java", "javascript", "typescript", "python"];
    const out = join(scratch("sg"), "out.sarif");
    const args = ["scan", "--metrics=off", "--disable-version-check", "--no-git-ignore", "--quiet", "--timeout", "30", "--sarif", "--output", out, ...dirs.flatMap((d) => ["--config", join(rules, d)]), target.folder];
    const started = Date.now();
    const p = await exec("semgrep", args, { cwd: scratch("sgcwd"), env: { ...process.env, SEMGREP_SEND_METRICS: "off", SEMGREP_ENABLE_VERSION_CHECK: "0" }, timeoutSeconds: ctx.timeoutSeconds });
    const seconds = (Date.now() - started) / 1000;
    if (!existsSync(out)) return { status: `failed (exit ${p.status}${p.timedOut ? ", timed out" : ""})`, findings: [], seconds, tool: { name: "semgrep", version: version("semgrep") }, notes: p.stderr.slice(-300) };
    return { status: "complete", findings: relativeTo(fromSarif(JSON.parse(readFileSync(out, "utf8"))), target.folder), seconds, tool: { name: "semgrep", version: version("semgrep"), rules: `semgrep-rules@${SEMGREP_RULES.sha.slice(0, 12)} dirs ${dirs.join(",")}`, command: "semgrep scan --config <rules>/<lang> --sarif" } };
  },
};

// ---- SpotBugs + FindSecBugs (Java bytecode) -------------------------------------------------------------------------
const POM = (n) => join(here, "java", n);
const spotbugs = {
  id: "spotbugs",
  label: "SpotBugs 4.8.6 + FindSecBugs 1.13.0",
  languages: ["java"],
  datasets: ["owasp"],
  available() { return run("mvn", ["-v"]).status === 0 && existsSync(javaBin("java")) ? null : "Maven or JDK 17 missing"; },
  async run(target, ctx) {
    const env = { ...process.env, JAVA_HOME: JAVA17 };
    const work = scratch("sb");
    const started = Date.now();
    const classes = await buildOwaspClasses(work, env, ctx);
    if (classes.error) return { status: `failed (${classes.error})`, findings: [], seconds: (Date.now() - started) / 1000, tool: { name: "spotbugs" } };
    const cp = join(work, "sb.cp");
    const sbcp = await exec("mvn", ["-q", "-B", "-f", POM("spotbugs-pom.xml"), "dependency:build-classpath", `-Dmdep.outputFile=${cp}`], { env, cwd: work, timeoutSeconds: 900 });
    if (sbcp.status !== 0) return { status: "failed (spotbugs jars not resolved)", findings: [], seconds: (Date.now() - started) / 1000, tool: { name: "spotbugs" }, notes: sbcp.stderr.slice(-300) };
    const plugin = readFileSync(cp, "utf8").split(":").find((j) => /findsecbugs-plugin-[\d.]+\.jar$/.test(j));
    const out = join(work, "sb.sarif");
    const t0 = Date.now(); // analysis only; the build is reported apart
    const p = await exec(javaBin("java"), ["-Xmx6g", "-cp", readFileSync(cp, "utf8"), "edu.umd.cs.findbugs.FindBugs2", "-pluginList", plugin, "-effort:max", "-low", "-auxclasspath", readFileSync(classes.cpFile, "utf8"), "-sarif", "-output", out, join(classes.dir, "classes/org/owasp/benchmark/testcode")], { env, cwd: work, timeoutSeconds: ctx.timeoutSeconds });
    const seconds = (Date.now() - t0) / 1000;
    if (!existsSync(out)) return { status: `failed (exit ${p.status}${p.timedOut ? ", timed out" : ""})`, findings: [], seconds, tool: { name: "spotbugs" }, notes: p.stderr.slice(-300) };
    // SpotBugs reports class-relative sources ("org/owasp/.../BenchmarkTest00001.java"); the case name is all the scorer reads.
    return { status: "complete", findings: fromSarif(JSON.parse(readFileSync(out, "utf8"))), seconds, buildSeconds: classes.seconds, tool: { name: "spotbugs", version: "4.8.6", plugin: "findsecbugs-plugin 1.13.0", command: "FindBugs2 -effort:max -low -sarif (bytecode of the cases; build time not included in seconds)" } };
  },
};

/** The reasoning effort the saved threads ran with (only that one field of the runtime settings is read). */
function observedReasoning(home) {
  const dir = join(home, ".0", "console-sessions");
  const seen = new Set();
  if (existsSync(dir)) for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try { const e = JSON.parse(readFileSync(join(dir, f), "utf8")).consoleState?.configuration?.runtime?.reasoningEffort; if (typeof e === "string") seen.add(e); } catch { /* skip */ }
  }
  return [...seen];
}

let owaspBuild;
/** Compile the OWASP cases with the pinned minimal pom (see java/owasp-benchmark-pom.xml). Shared by SpotBugs and CodeQL. */
async function buildOwaspClasses(work, env, ctx) {
  if (owaspBuild) return owaspBuild;
  const src = join(owaspDir(), "src/main/java");
  const dir = join(cacheDir, "owasp-build");
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const mvnArgs = ["-q", "-B", "-f", POM("owasp-benchmark-pom.xml"), `-Dowasp.src=${src}`, `-Dshim.src=${join(here, "java/shim")}`, `-Dout.dir=${dir}`];
  const c = await exec("mvn", [...mvnArgs, "compile"], { env, cwd: work, timeoutSeconds: 1800 });
  const cpFile = join(dir, "compile.cp");
  const k = await exec("mvn", [...mvnArgs, "dependency:build-classpath", `-Dmdep.outputFile=${cpFile}`], { env, cwd: work, timeoutSeconds: 900 });
  if (c.status !== 0 || k.status !== 0 || !existsSync(join(dir, "classes"))) return { error: `maven build failed: ${(c.stderr || c.stdout || k.stderr).slice(-200)}` };
  owaspBuild = { dir, cpFile, seconds: (Date.now() - started) / 1000 };
  return owaspBuild;
}

// ---- CodeQL with the public query packs -----------------------------------------------------------------------------
export const CODEQL_PACKS = { java: "codeql/java-queries@1.12.2", javascript: "codeql/javascript-queries@2.5.2" };
const codeql = {
  id: "codeql",
  label: "CodeQL CLI 2.27.6 + public security-extended packs",
  languages: ["java", "javascript", "typescript"],
  // License: open-source codebases only (see docs). Every dataset below is OSI-licensed; the folder is checked by the runner.
  available() { return run("codeql", ["version"]).status === 0 ? null : "codeql is not installed (brew install --cask codeql)"; },
  async run(target, ctx) {
    const lang = target.language === "typescript" ? "javascript" : target.language;
    if (!CODEQL_PACKS[lang]) return { status: `skipped (no pack for ${target.language})`, findings: [], seconds: 0, tool: { name: "codeql" } };
    const work = scratch("cq");
    const db = join(work, "db");
    const env = { ...process.env, JAVA_HOME: JAVA17 };
    const started = Date.now();
    const create = ["database", "create", db, `--language=${lang}`, `--source-root=${target.folder}`, "--overwrite"];
    if (lang === "java") {
      const src = join(owaspDir(), "src/main/java");
      if (!target.folder.startsWith(owaspDir())) return { status: "skipped (java build only set up for the OWASP Benchmark)", findings: [], seconds: 0, tool: { name: "codeql" } };
      create.push(`--command=mvn -q -B -f ${POM("owasp-benchmark-pom.xml")} -Dowasp.src=${src} -Dshim.src=${join(here, "java/shim")} -Dout.dir=${join(work, "build")} clean compile`);
    }
    const c = await exec("codeql", create, { env, cwd: work, timeoutSeconds: ctx.timeoutSeconds });
    if (c.status !== 0) return { status: `failed (database create exit ${c.status})`, findings: [], seconds: (Date.now() - started) / 1000, tool: { name: "codeql" }, notes: (c.stderr || c.stdout).slice(-400) };
    const out = join(work, "out.sarif");
    const a = await exec("codeql", ["database", "analyze", db, `${CODEQL_PACKS[lang].replace("@", "@")}:codeql-suites/${lang}-security-extended.qls`, "--format=sarif-latest", `--output=${out}`, "--sarif-add-baseline-file-info", "--threads=0"], { env, cwd: work, timeoutSeconds: ctx.timeoutSeconds });
    const seconds = (Date.now() - started) / 1000;
    if (!existsSync(out)) return { status: `failed (analyze exit ${a.status})`, findings: [], seconds, tool: { name: "codeql" }, notes: (a.stderr || a.stdout).slice(-400) };
    return { status: "complete", findings: relativeTo(fromSarif(JSON.parse(readFileSync(out, "utf8"))), target.folder), seconds, tool: { name: "codeql", version: version("codeql", ["version"]), pack: CODEQL_PACKS[lang], suite: `${lang}-security-extended`, command: "database create + database analyze (database build included in seconds)" } };
  },
};

// ---- 0 scan with the model tier ----------------------------------------------------------------------------------------
const zeroModel = {
  id: "zero-model",
  label: `0 scan, ${MODEL.provider}/${MODEL.model}`,
  languages: ["java", "typescript", "javascript", "python"],
  model: true,
  available() {
    if (!existsSync(defaultCli)) return "the CLI is not built (pnpm --filter @0/cli... build)";
    const auth = process.env.ZERO_CODEX_AUTH_JSON_PATH ?? join(homedir(), ".codex", "auth.json");
    return existsSync(auth) ? null : "no chatgpt-codex login file found (the file is only checked for existence, never read here)";
  },
  async run(target, ctx) {
    const root = scratch("zero");
    const home = join(root, "home");
    const env = isolatedEnv(home);
    env.ZERO_CODEX_AUTH_JSON_PATH = process.env.ZERO_CODEX_AUTH_JSON_PATH ?? join(homedir(), ".codex", "auth.json");
    const fg = foxguardPath();
    if (fg) env.ZERO_FOXGUARD_PATH = fg;
    const out = join(root, "report.json");
    const args = [defaultCli, "scan", target.folder, "--budget", String(ctx.budgetUsd), "--format", "json", "-o", out, "--timeout", String(ctx.timeoutSeconds), "--provider", MODEL.provider, "--model", MODEL.model, "--concurrency", String(ctx.concurrency ?? 1), ...(ctx.reasoning ? ["--reasoning", ctx.reasoning] : [])];
    const started = Date.now();
    // A scan that dies in its first seconds without a report (the CLI could not start its console, a transient start-up
    // failure) is retried; the attempts are recorded. A scan that ran and failed is not retried.
    let p, report, attempts = 0;
    do {
      attempts++;
      p = await exec(process.execPath, args, { cwd: repoRoot, env, timeoutSeconds: ctx.timeoutSeconds + 180 });
      try { report = JSON.parse(readFileSync(out, "utf8")); } catch { report = undefined; }
      if (!report && !p.timedOut && Date.now() - started < 90000 && attempts < 3) await new Promise((r) => setTimeout(r, 20000)); else break;
    } while (true);
    const seconds = (Date.now() - started) / 1000;
    const sessions = sessionTotals(home);
    const metrics = readMetrics(home, "scan");
    // What the sessions say the run used: a different model or provider fails the run. No fallback is accepted.
    const models = sessions.models, providers = sessions.providers;
    const modelOk = !report || (models.length > 0 && models.every((m) => m === MODEL.model) && providers.every((x) => x === MODEL.provider));
    const status = !report ? `failed (no report, exit ${p.status}${p.timedOut ? ", timed out" : ""}, ${attempts} attempt(s))` : !modelOk ? `model-mismatch (models ${JSON.stringify(models)}, providers ${JSON.stringify(providers)})` : report.status ?? "unknown";
    return {
      status,
      attempts,
      notes: report ? undefined : String(p.stderr || p.stdout).replace(/\s+/g, " ").slice(-300),
      findings: report ? fromZeroReport(report) : [],
      seconds,
      tokens: report?.tokens ?? metrics.tokens ?? null,
      costUsd: report?.costUsd ?? metrics.costUsd ?? null,
      model: { provider: MODEL.provider, model: MODEL.model, observedModels: models, observedProviders: providers, reasoning: ctx.reasoning ?? "engine default (not overridden)", observedReasoning: observedReasoning(home), prepass: "auto (foxguard leads)" },
      coverage: report?.coverage?.statement ?? null,
      // Per-unit failure class, redacted error and attempt count from the scan report (issue #934).
      coverageFailures: report?.coverage?.failures ?? null,
      coverageRetries: report?.coverage?.retries ?? null,
      unitResults: report?.coverage?.unitResults ?? null,
      warnings: (report?.warnings ?? []).slice(0, 5),
      tool: { name: "0 scan", version: version(process.execPath, [defaultCli, "--version"]), command: `0 scan <folder> --provider ${MODEL.provider} --model ${MODEL.model} --budget ${ctx.budgetUsd} --timeout ${ctx.timeoutSeconds} --concurrency ${ctx.concurrency ?? 1}` },
      modelMismatch: !modelOk,
      rateLimited: /rate[- ]?limit|too many requests|\b429\b|usage limit|quota/i.test(`${p.stderr}\n${report?.error ?? ""}`) && !report,
    };
  },
};

// ---- import: a scanner you ran yourself (a commercial tool's SARIF or CSV export) ----------------------------------------
const importer = {
  id: "import",
  label: "Imported export",
  languages: ["java", "typescript", "javascript", "python"],
  available() { return null; },
  async run(target, ctx) {
    const findings = relativeTo(readFindingsFile(ctx.file), target.folder);
    return { status: "imported", findings, seconds: null, tool: { name: ctx.label ?? "import", source: ctx.file.split("/").pop(), note: "findings from a file the operator produced; nothing was run here" } };
  },
};

export const SCANNERS = { foxguard, semgrep, spotbugs, codeql, "zero-model": zeroModel, import: importer };
