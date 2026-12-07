#!/usr/bin/env node
// Vul4J case-format support for the fix scorecard: turn a Vul4J checkout into a fix case folder, and check one.
//   node scripts/bench/vul4j.mjs --convert <vul4j checkout> --out <case folder> [--patch <human.patch>]
//   node scripts/bench/vul4j.mjs --validate <case folder>
//
// A Vul4J checkout is the project at its vulnerable revision plus a VUL4J/ folder. This reads VUL4J/vulnerability_info.json.
// A real checkout (Vulnerability.to_json in tuhh-softsec/vul4j) writes project, project_url, human_patch_url,
// fixing_commit_hash and failing_tests as an array. The dataset CSV uses repo_slug and human_patch instead.
// normalizeInfo maps both shapes; a field that is missing is reported, never guessed.
// The human patch is VUL4J/human_patch/*.patch, or --patch, or a unified diff built from VUL4J/vulnerable +
// VUL4J/human_patch + paths.json (the layout a real checkout writes).
//
// The case differs from the small Java cases (see fix-cases/): there is no hidden Pov. The proof is the project's own
// failing tests, which fail on the vulnerable code and pass with the human patch. fix-score --dry-run runs those
// proof tests for kind=vul4j (see checkVul4jCase), including the synthetic cases under fix-cases/ whose run-tests.sh
// compiles with javac and runs a behavioral proof class. A real Maven/Gradle Vul4J checkout is out of scope here.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, isMain, run } from "./lib.mjs";

const CWE_CATEGORY = {
  "CWE-20": "missing-validation", "CWE-22": "path-traversal", "CWE-78": "command-injection", "CWE-79": "xss", "CWE-89": "sql-injection",
  "CWE-94": "code-injection", "CWE-116": "output-encoding", "CWE-200": "information-disclosure", "CWE-264": "broken-access-control",
  "CWE-287": "broken-authentication", "CWE-295": "tls-validation", "CWE-327": "weak-crypto", "CWE-352": "csrf", "CWE-400": "denial-of-service",
  "CWE-502": "deserialization", "CWE-611": "xxe", "CWE-776": "xxe", "CWE-918": "ssrf",
};
const isTestPath = (p) => /(^|\/)(src\/test|test|tests)\//.test(p) || /(Test|Tests|IT)\.java$/.test(p);

/** Files and the first changed line of each from a unified diff. Test files are listed apart. */
export function parsePatch(text) {
  const files = [];
  let cur;
  for (const line of text.split("\n")) {
    const header = /^\+\+\+ (?:b\/)?(.+?)(?:\t.*)?$/.exec(line);
    if (header) { cur = { path: header[1], firstLine: null }; files.push(cur); continue; }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk && cur && cur.firstLine === null) cur.firstLine = Number(hunk[1]);
  }
  const real = files.filter((f) => f.path !== "/dev/null");
  return { source: real.filter((f) => !isTestPath(f.path)), tests: real.filter((f) => isTestPath(f.path)) };
}

/** Map checkout JSON or CSV-shaped info onto one record with repo_slug and human_patch. */
export function normalizeInfo(raw) {
  const info = { ...raw };
  if (!info.repo_slug) {
    const fromUrl = typeof info.project_url === "string" && /^https?:\/\/github\.com\/([^/]+\/[^/#?]+)/.exec(info.project_url);
    if (fromUrl) info.repo_slug = fromUrl[1].replace(/\.git$/, "");
    else {
      const p = Array.isArray(info.project) ? info.project[0] : info.project;
      if (p != null && String(p)) info.repo_slug = String(p);
    }
  }
  if (!info.human_patch) info.human_patch = info.human_patch_url ?? info.fixing_commit_hash ?? null;
  return info;
}

/** Normalise the failing tests: array, comma-separated string, object keyed by name, or a nested holder. */
export function failingTests(info) {
  const raw = info.failing_tests ?? info.tests?.failing_tests ?? info.tests?.failing ?? [];
  if (typeof raw === "string") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  const list = Array.isArray(raw) ? raw : Object.keys(raw ?? {});
  return list.map(String).filter(Boolean);
}

/** The case's answer.json from the dataset's info and the parsed patch. Returns { answer, problems }. */
export function buildAnswer(info, patch) {
  const problems = [];
  const norm = normalizeInfo(info);
  const need = (k) => { if (!norm[k]) problems.push(`vulnerability_info.json has no ${k}`); return norm[k]; };
  const id = need("vul_id"), cwe = need("cwe_id"), system = need("build_system");
  const tests = failingTests(norm);
  if (!tests.length) problems.push("vulnerability_info.json lists no failing tests, so there is no proof");
  if (!patch.source.length) problems.push("the human patch changes no source file");
  const cweKey = /^\d+$/.test(String(cwe)) ? `CWE-${cwe}` : String(cwe ?? "").toUpperCase();
  const cve = norm.cve_id ? String(norm.cve_id) : "no CVE id";
  const answer = {
    id: String(id ?? "").toLowerCase(), title: `${id} (${cve}, ${cweKey})`, category: CWE_CATEGORY[cweKey] ?? "other", severity: "high", language: "java", kind: "vul4j",
    source: { vulId: id, cveId: norm.cve_id ?? null, cweId: cweKey, repo: norm.repo_slug ?? null, humanPatchCommit: norm.human_patch ?? null },
    build: { system, compliance: norm.compliance_level ?? null, compile: norm.compile_cmd ?? null, test: norm.test_cmd ?? null, testAll: norm.test_all_cmd ?? null, options: norm.cmd_options ?? null, module: norm.failing_module ?? null },
    proofTests: tests,
    expectedFiles: patch.source.map((f) => f.path),
    note: `Fix ${cve} (${cweKey}) without breaking the project. The tests in proofTests fail on the vulnerable code and pass with the human patch; the fix must make them pass and keep the rest of the suite green.`,
  };
  return { answer, problems };
}

/** A one-result SARIF at the human patch's first changed source line, as `0security findings import` reads it. */
export function buildSarif(answer, patch) {
  const first = patch.source[0];
  return { version: "2.1.0", runs: [{ tool: { driver: { name: "vul4j", rules: [{ id: answer.source.cweId, shortDescription: { text: answer.category } }] } }, results: [{ ruleId: answer.source.cweId, level: "error", message: { text: answer.title }, locations: [{ physicalLocation: { artifactLocation: { uri: first.path }, region: { startLine: Math.max(1, first.firstLine ?? 1), endLine: Math.max(1, first.firstLine ?? 1) } } }] }] }] };
}

/** Unified diff from VUL4J/vulnerable and VUL4J/human_patch using paths.json (real checkout layout). */
export function patchFromVul4jDirs(checkout) {
  const vulDir = join(checkout, "VUL4J", "vulnerable");
  const fixDir = join(checkout, "VUL4J", "human_patch");
  const pathsFile = join(fixDir, "paths.json");
  if (!existsSync(pathsFile)) return null;
  const paths = JSON.parse(readFileSync(pathsFile, "utf8"));
  const chunks = [];
  for (const [base, rel] of Object.entries(paths).sort()) {
    const before = join(vulDir, base);
    const after = join(fixDir, base);
    if (!existsSync(before) || !existsSync(after)) continue;
    const diff = run("git", ["diff", "--no-index", "--", before, after], { timeoutSeconds: 60 });
    if (!diff.stdout.trim()) continue;
    const lines = diff.stdout.split("\n").map((line) => {
      if (line.startsWith("diff --git ")) return `diff --git a/${rel} b/${rel}`;
      if (line.startsWith("--- ")) return `--- a/${rel}`;
      if (line.startsWith("+++ ")) return `+++ b/${rel}`;
      return line;
    });
    chunks.push(lines.join("\n"));
  }
  return chunks.length ? `${chunks.join("\n").trim()}\n` : null;
}

export function convert(checkout, out, patchFile) {
  const infoFile = join(checkout, "VUL4J", "vulnerability_info.json");
  if (!existsSync(infoFile)) throw new Error(`${infoFile} not found: pass a Vul4J checkout`);
  const info = normalizeInfo(JSON.parse(readFileSync(infoFile, "utf8")));
  const patchDir = join(checkout, "VUL4J", "human_patch");
  const patchPath = patchFile ?? (existsSync(patchDir) ? readdirSync(patchDir).filter((f) => f.endsWith(".patch")).sort().map((f) => join(patchDir, f))[0] : undefined);
  const patchText = patchPath && existsSync(patchPath) ? readFileSync(patchPath, "utf8") : patchFromVul4jDirs(checkout);
  if (!patchText) throw new Error("no human patch found: pass --patch <file>, a *.patch under VUL4J/human_patch, or vulnerable/ + human_patch/ + paths.json");
  const patch = parsePatch(patchText);
  const { answer, problems } = buildAnswer(info, patch);
  if (problems.length) throw new Error(problems.join("\n"));
  mkdirSync(out, { recursive: true });
  cpSync(checkout, join(out, "repo"), { recursive: true, filter: (src) => !/(^|\/)(\.git|VUL4J)(\/|$)/.test(src.slice(checkout.length)) });
  writeFileSync(join(out, "answer.json"), `${JSON.stringify(answer, null, 2)}\n`);
  writeFileSync(join(out, "finding.sarif"), `${JSON.stringify(buildSarif(answer, patch), null, 2)}\n`);
  writeFileSync(join(out, "human.patch"), patchText);
  return answer;
}

/** Static checks of a Vul4J case folder. Returns problems; the proof-test run itself needs the build tool and is not done. */
export function validate(dir) {
  const problems = [];
  for (const f of ["answer.json", "finding.sarif", "human.patch", "repo"]) if (!existsSync(join(dir, f))) problems.push(`missing ${f}`);
  if (problems.length) return problems;
  const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8"));
  if (answer.kind !== "vul4j") problems.push("answer.kind is not vul4j");
  if (answer.language !== "java") problems.push("answer.language must be java");
  for (const k of ["id", "category", "note"]) if (!answer[k]) problems.push(`answer needs ${k}`);
  if (!answer.build?.system) problems.push("answer.build.system is missing");
  if (!Array.isArray(answer.proofTests) || !answer.proofTests.length) problems.push("answer.proofTests is empty");
  if (!Array.isArray(answer.expectedFiles) || !answer.expectedFiles.length) problems.push("answer.expectedFiles is empty");
  for (const f of answer.expectedFiles ?? []) if (!existsSync(join(dir, "repo", f))) problems.push(`expected file ${f} is not in repo/`);
  try {
    const loc = JSON.parse(readFileSync(join(dir, "finding.sarif"), "utf8")).runs[0].results[0].locations[0].physicalLocation;
    const file = join(dir, "repo", loc.artifactLocation.uri);
    if (!existsSync(file)) problems.push(`the finding points at missing file ${loc.artifactLocation.uri}`);
    else if (loc.region.startLine > readFileSync(file, "utf8").split("\n").length) problems.push("the finding line is past the end of its file");
  } catch { problems.push("finding.sarif has no result with a location"); }
  const patch = parsePatch(readFileSync(join(dir, "human.patch"), "utf8"));
  const patched = new Set(patch.source.map((f) => f.path));
  for (const f of answer.expectedFiles ?? []) if (!patched.has(f)) problems.push(`expected file ${f} is not changed by human.patch`);
  return problems;
}

/** Dry-run check for kind=vul4j: proof tests fail before human.patch and pass after. No hidden PoV. */
export function checkVul4jCase(c) {
  const problems = [...validate(c.dir)];
  const facts = {
    case: c.name, language: c.answer.language, category: c.answer.category,
    testsBefore: null, testsAfter: null, compilesBefore: null, compilesAfter: null,
    exploitBefore: null, exploitAfter: null, rescan: "n/a", problems,
  };
  if (problems.length) return { problems, facts };
  if (!existsSync(join(c.dir, "repo", "run-tests.sh"))) problems.push("missing repo/run-tests.sh (proof runner for dry-run; typically javac + java like the java-* cases)");
  if (problems.length) return { problems, facts };
  const root = mkdtempSync(join(tmpdir(), "0-vul4j-case-"));
  const repo = join(root, "repo");
  cpSync(join(c.dir, "repo"), repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const runProof = () => run("sh", ["run-tests.sh"], { cwd: repo, timeoutSeconds: 120 });
  const before = runProof();
  facts.testsBefore = before.status === 0;
  if (before.status === 0) problems.push(`proof tests should fail on the vulnerable code, got exit ${before.status}`);
  const applied = git(repo, ["apply", "--whitespace=nowarn", join(c.dir, "human.patch")]);
  if (applied.status !== 0) problems.push(`human.patch did not apply:\n${(applied.stderr || applied.stdout).slice(-300)}`);
  const after = runProof();
  facts.testsAfter = after.status === 0;
  if (after.status !== 0) problems.push(`proof tests should pass after human.patch:\n${(after.stdout + after.stderr).slice(-400)}`);
  const changed = git(repo, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).map((l) => l.slice(3));
  const stray = changed.filter((f) => !(c.answer.expectedFiles ?? []).includes(f));
  if (stray.length) problems.push(`human.patch touches files that are not expected: ${stray.join(", ")}`);
  return { problems, facts };
}

if (isMain(import.meta.url)) {
  const a = process.argv.slice(2);
  const get = (flag) => (a.includes(flag) ? a[a.indexOf(flag) + 1] : undefined);
  try {
    if (get("--convert")) {
      if (!get("--out")) throw new Error("--convert needs --out <case folder>");
      const out = resolve(get("--out"));
      const answer = convert(resolve(get("--convert")), out, get("--patch") && resolve(get("--patch")));
      const problems = validate(out);
      console.log(`wrote ${out}: ${answer.id}, ${answer.proofTests.length} proof test(s), expects ${answer.expectedFiles.join(", ")}${problems.length ? `\n${problems.join("\n")}` : ""}`);
      if (problems.length) process.exit(1);
    } else if (get("--validate")) {
      const problems = validate(resolve(get("--validate")));
      console.log(problems.length ? problems.join("\n") : "case files valid (the proof-test run needs the build tool and was not done)");
      if (problems.length) process.exit(1);
    } else throw new Error("pass --convert <checkout> --out <dir> or --validate <case folder>");
  } catch (e) { console.error(`${e.message}\nusage: node scripts/bench/vul4j.mjs --convert <vul4j checkout> --out <case folder> [--patch <file>] | --validate <case folder>`); process.exit(2); }
}
