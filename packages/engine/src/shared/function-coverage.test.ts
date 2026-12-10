import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateFunctionCoverage,
  extractRiskyFunctions,
  formatHotspotFollowUp,
} from "./function-coverage.js";

const dirs: string[] = [];
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "0-fn-cov-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("extractRiskyFunctions", () => {
  it("extracts risky Rust, TS/JS, Python, and Go functions across sink categories", () => {
    const root = makeRepo();
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src/archive.rs"),
      [
        "pub fn safe_helper(x: i32) -> i32 { x + 1 }",
        "",
        "pub async fn extract_entry(root: &PathBuf, entry: &str) {",
        "    let out = root.join(entry);",
        "    std::fs::write(out, b\"data\").unwrap();",
        "    let _guard = state.lock().await;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src/runner.ts"),
      [
        "import { execFile } from 'node:child_process';",
        "export async function runUserTool(cmd: string) {",
        "  return execFile('sh', ['-c', cmd]);",
        "}",
        "export function configureCors(app: any) {",
        "  app.use(cors({ origin: '*' }));",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src/proxy.py"),
      [
        "def fetch_remote(url):",
        "    return requests.get(url)",
        "",
        "def pure_math(a, b):",
        "    return a + b",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src/auth.go"),
      [
        "func VerifyWebhook(secret string, token string) bool {",
        "    return hmac.Equal([]byte(secret), []byte(token))",
        "}",
      ].join("\n"),
    );

    const extracted = extractRiskyFunctions(root, [
      "src/archive.rs",
      "src/runner.ts",
      "src/proxy.py",
      "src/auth.go",
    ]);

    expect(extracted.map((f) => `${f.file}:${f.name}`)).toEqual([
      "src/archive.rs:extract_entry",
      "src/runner.ts:runUserTool",
      "src/runner.ts:configureCors",
      "src/proxy.py:fetch_remote",
      "src/auth.go:VerifyWebhook",
    ]);
    expect(extracted[0]!.categories).toEqual(expect.arrayContaining(["path-fs", "lock-await"]));
    expect(extracted[1]!.categories).toContain("exec-spawn");
    expect(extracted[2]!.categories).toContain("security-config");
    expect(extracted[3]!.categories).toContain("http-io");
    expect(extracted[4]!.categories).toContain("auth-crypto");
  });

  it("rejects symlinks and path-traversal entries escaping the repository root, and enforces max file cap", () => {
    const parent = makeRepo();
    const repo = join(parent, "repo");
    mkdirSync(repo);
    writeFileSync(join(parent, "outside.ts"), "export function leakOutside(x: string) { return execSync(x); }\n");
    symlinkSync(join(parent, "outside.ts"), join(repo, "escape.ts"));
    writeFileSync(join(repo, "ok1.ts"), "export function okOne(x: string) { return execSync(x); }\n");
    writeFileSync(join(repo, "ok2.ts"), "export function okTwo(x: string) { return execSync(x); }\n");
    writeFileSync(join(repo, "ok3.ts"), "export function okThree(x: string) { return execSync(x); }\n");

    const confined = extractRiskyFunctions(repo, [
      "../outside.ts",
      "/etc/passwd",
      "escape.ts",
      "ok1.ts",
    ]);
    expect(confined.map((f) => `${f.file}:${f.name}`)).toEqual(["ok1.ts:okOne"]);

    const capped = extractRiskyFunctions(repo, ["ok1.ts", "ok2.ts", "ok3.ts"], 2);
    expect(capped.map((f) => f.name)).toEqual(["okOne", "okTwo"]);
  });

  it("detects sinks inside brace-delimited functions exceeding 250 lines", () => {
    const root = makeRepo();
    const body = [
      "export function massiveHandler(input: string) {",
      ...Array.from({ length: 170 }, (_, i) => `  const pad${i} = ${i};`),
      "  const out = execSync(input);",
      ...Array.from({ length: 130 }, (_, i) => `  const tail${i} = ${i};`),
      "  return out;",
      "}",
    ].join("\n");
    writeFileSync(join(root, "huge.ts"), body);

    const extracted = extractRiskyFunctions(root, ["huge.ts"]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]!.name).toBe("massiveHandler");
    expect(extracted[0]!.categories).toContain("exec-spawn");
    expect(extracted[0]!.endLine).toBe(250);
  });
});

describe("evaluateFunctionCoverage & formatHotspotFollowUp", () => {
  it("flags bulk-skimmed files when >= 6 files are concatenated without targeted reads", () => {
    const root = makeRepo();
    const files: string[] = [];
    for (let i = 0; i < 6; i++) {
      const f = `f${i}.ts`;
      files.push(f);
      writeFileSync(
        join(root, f),
        i === 2
          ? "export function execBackup(arg: string) { return execSync(arg); }\n"
          : `export function noop${i}() { return ${i}; }\n`,
      );
    }

    const bulkCalls = `bash\t${JSON.stringify({ command: `cat ${files.join(" ")}` })}`;
    const report = evaluateFunctionCoverage(root, files, bulkCalls, "Reviewed all files, no issues.");

    expect(report.bulkSkimmedFiles).toEqual(files);
    expect(report.targetedFiles).toEqual([]);
    expect(report.uncoveredFunctions.map((f) => f.name)).toEqual(["execBackup"]);

    const prompt = formatHotspotFollowUp(report);
    expect(prompt).toBeDefined();
    expect(prompt).toContain("execBackup");
    expect(prompt).toContain("f2.ts:1");
    expect(prompt).toContain("Bulk-skimmed files");
  });

  it("marks risky functions covered when read via targeted read, subagent slice, or named in text", () => {
    const root = makeRepo();
    const files: string[] = [];
    for (let i = 0; i < 6; i++) {
      const f = `m${i}.py`;
      files.push(f);
      writeFileSync(
        join(root, f),
        i === 0
          ? "def targeted_exec(x):\n    subprocess.Popen(x, shell=True)\n"
          : i === 1
            ? "def subagent_auth(token):\n    return verify_token(token)\n"
            : i === 2
              ? "def discussed_fetch(url):\n    return requests.get(url)\n"
              : `def clean_${i}():\n    return ${i}\n`,
      );
    }

    const calls = [
      `bash\t${JSON.stringify({ command: `cat ${files.join(" ")}` })}`,
      `read_file\t${JSON.stringify({ path: "m0.py" })}`,
      `spawn_agent\t${JSON.stringify({ task: "Review m1.py for auth issues" })}`,
    ].join("\n");
    const assistantText = "Checked discussed_fetch in m2.py and confirmed URL validation.";

    const report = evaluateFunctionCoverage(root, files, calls, assistantText);
    expect(report.uncoveredFunctions).toEqual([]);
    expect(report.coveredFunctions.map((f) => f.name)).toEqual([
      "targeted_exec",
      "subagent_auth",
      "discussed_fetch",
    ]);
    expect(report.bulkSkimmedFiles).toEqual(["m2.py", "m3.py", "m4.py", "m5.py"]);

    // When only targeted/subagent reads covered all files (no bulk skim), prompt is undefined
    const cleanCalls = files.map((f) => `read_file\t${JSON.stringify({ path: f })}`).join("\n");
    const cleanReport = evaluateFunctionCoverage(root, files, cleanCalls);
    expect(cleanReport.uncoveredFunctions).toEqual([]);
    expect(cleanReport.bulkSkimmedFiles).toEqual([]);
    expect(formatHotspotFollowUp(cleanReport)).toBeUndefined();
  });

  it("bounds follow-up output to the requested limit", () => {
    const root = makeRepo();
    const fns = Array.from({ length: 10 }, (_, i) => `export function sinkFn${i}(x: string) { execSync(x); }`).join("\n");
    writeFileSync(join(root, "many.ts"), fns);

    const report = evaluateFunctionCoverage(root, ["many.ts"], "");
    const prompt = formatHotspotFollowUp(report, 3);
    expect(prompt).toBeDefined();
    expect(prompt).toContain("and 7 more");
  });

  it("handles malformed bracket globs and pathological wildcard chains without throwing or hanging", () => {
    const root = makeRepo();
    mkdirSync(join(root, "routes"));
    writeFileSync(join(root, "routes/[id].ts"), "export function getById(x: string) { return execSync(x); }\n");
    writeFileSync(join(root, "app.ts"), "export function runApp(x: string) { return execSync(x); }\n");
    writeFileSync(join(root, "other.ts"), "export function runOther(x: string) { return execSync(x); }\n");

    const nastyCalls = [
      `bash\t${JSON.stringify({ command: 'find . -name "a[b" | xargs cat' })}`,
      `bash\t${JSON.stringify({ command: 'cat "x[z-a]*.ts"' })}`,
      `bash\t${JSON.stringify({ command: `cat "${"**/".repeat(30)}app.ts"` })}`,
      `bash\t${JSON.stringify({ command: `cat "${"a*".repeat(20)}other.ts"` })}`,
      `bash\t${JSON.stringify({ command: "cat routes/[id].ts" })}`,
    ].join("\n");

    const t0 = Date.now();
    const report = evaluateFunctionCoverage(root, ["routes/[id].ts", "app.ts", "other.ts"], nastyCalls);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(report.targetedFiles).toContain("routes/[id].ts");
    expect(report.targetedFiles).toContain("app.ts");
    expect(report.uncoveredFunctions.map((f) => f.name)).toEqual(["runOther"]);
  });
});
