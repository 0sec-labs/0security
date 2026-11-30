// Ground-truth sets for the scanner comparison. Each is pinned by commit and fetched at run time into a cache folder
// outside the repository (nothing third-party is vendored: the OWASP Benchmark is GPL-2.0 and large).
//   owasp  OWASP Benchmark Java v1.2beta (2,740 cases): expectedresults CSV, scored per category by score.mjs
//   hard   our frozen hard fixtures (scripts/bench/code-index-hard): strict matcher from scripts/bench/match.mjs
//   apps   known-vulnerable apps: DVNA, NodeGoat, VAmPI (keys in scripts/bench/real-apps) and Juice Shop (derived key)
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseExpectedResults } from "../triage-truth.mjs";
import { buildCopy, listScanFiles, loadKeys } from "../real-apps.mjs";
import { git, repoRoot, run } from "../lib.mjs";

export const here = dirname(fileURLToPath(import.meta.url));
export const cacheDir = process.env.BENCH_COMPARE_CACHE ?? join(tmpdir(), "0-bench-compare");

export const OWASP = {
  repo: "https://github.com/OWASP-Benchmark/BenchmarkJava",
  tag: "1.2beta",
  sha: "2734ae486356765ea4e45393a28e20bcb5047f8c",
  csv: "expectedresults-1.2beta.csv",
  csvSha256: "ae8e9386b13ec0164500f1a6fa3d0fa981495911a0f29e88a611e9a9df1b4567",
  cases: 2740,
  license: "GPL-2.0",
};
export const JUICE = { repo: "https://github.com/juice-shop/juice-shop", tag: "v20.5.0", sha: "ab1f9935be5aaaaab0e9f9cfe5daf6f237764f23", license: "MIT" };
export const SEMGREP_RULES = { repo: "https://github.com/semgrep/semgrep-rules", sha: "a5ad1714f00c9f7fde980cab0ea1d6dc6d414fd2", license: "Semgrep Rules License v1.0 (internal business use; not redistributed here)" };

export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Fetch exactly the pinned commit, shallow, without a shell, into cache/<name>. Never overwrites; verifies the commit. */
export function pinnedClone(name, repo, sha, { log = console.log } = {}) {
  const dir = join(cacheDir, name);
  const head = () => run("git", ["-C", dir, "rev-parse", "HEAD"]);
  if (existsSync(join(dir, ".git"))) {
    const h = head();
    if (h.status === 0 && h.stdout.trim() === sha) return dir;
    throw new Error(`${dir} exists but is at ${h.stdout.trim().slice(0, 12)}, not the pinned ${sha.slice(0, 12)}; remove it to fetch again`);
  }
  mkdirSync(dir, { recursive: true });
  for (const s of [["init", "-q"], ["remote", "add", "origin", repo], ["fetch", "--depth", "1", "-q", "origin", sha], ["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]]) {
    const r = git(dir, s, { timeoutSeconds: 900 });
    if (r.status !== 0) throw new Error(`git ${s[0]} for ${name} failed: ${r.stderr.trim().slice(-300)}`);
  }
  if (head().stdout.trim() !== sha) throw new Error(`${name}: fetched commit is not ${sha}`);
  log(`fetched ${name} at ${sha.slice(0, 12)}`);
  return dir;
}

// ---- OWASP Benchmark ------------------------------------------------------------------------------------------------
export function owaspDir() { return pinnedClone("BenchmarkJava", OWASP.repo, OWASP.sha); }

export function owaspCases() {
  const dir = owaspDir();
  const raw = readFileSync(join(dir, OWASP.csv));
  if (sha256(raw) !== OWASP.csvSha256) throw new Error(`${OWASP.csv} does not match the pinned SHA-256 ${OWASP.csvSha256}`);
  const rows = parseExpectedResults(raw.toString("utf8"));
  if (rows.length !== OWASP.cases) throw new Error(`expected ${OWASP.cases} cases, parsed ${rows.length}`);
  return rows;
}

export const splitsDir = join(here, "splits");
export const heldOutOwaspNames = () => new Set(readJson(join(splitsDir, "owasp-heldout.json")).cases);
export const modelSampleNames = () => readJson(join(splitsDir, "owasp-model-sample.json")).cases;

/** The OWASP case subsets a report can score: all, dev (not held out), heldout, sample (the model-tier sample, taken from dev). */
export function owaspSubsets(rows) {
  const held = heldOutOwaspNames();
  const sample = new Set(modelSampleNames());
  return {
    all: rows,
    dev: rows.filter((r) => !held.has(r.name)),
    heldout: rows.filter((r) => held.has(r.name)),
    sample: rows.filter((r) => sample.has(r.name)),
  };
}

/** A scratch folder holding only the named cases' source files: what a per-file model scan sees. */
export function stageOwaspCases(names) {
  const dir = join(owaspDir(), "src/main/java/org/owasp/benchmark/testcode");
  const root = mkdtempSync(join(tmpdir(), "0-cmp-owasp-"));
  const folder = join(root, "app");
  mkdirSync(folder, { recursive: true });
  for (const n of names) cpSync(join(dir, `${n}.java`), join(folder, `${n}.java`));
  return { root, folder };
}

// ---- hard fixtures --------------------------------------------------------------------------------------------------
const hardRoot = join(repoRoot, "scripts/bench/code-index-hard");
export const HARD = [
  { name: "java-ledger", dir: join(hardRoot, "fixtures/java-ledger"), language: "java", split: "dev" },
  { name: "ts-workspace", dir: join(hardRoot, "fixtures/ts-workspace"), language: "typescript", split: "dev" },
  { name: "variants-tenant", dir: join(hardRoot, "variants/variants-tenant"), language: "typescript", split: "heldout" },
];
export const hardAnswer = (f) => readJson(join(f.dir, "answer.json"));

/** The fixture's code without its answer key, in a scratch folder. */
export function stageHard(f) {
  const root = mkdtempSync(join(tmpdir(), "0-cmp-hard-"));
  const folder = join(root, "app");
  cpSync(f.dir, folder, { recursive: true, filter: (s) => !s.endsWith("answer.json") && !s.endsWith("README.md") });
  return { root, folder };
}

// ---- known-vulnerable apps ------------------------------------------------------------------------------------------
export const APP_SPLIT = { dvna: "dev", vampi: "dev", nodegoat: "heldout", "juice-shop": "heldout" };
const juiceKeyFile = join(here, "keys/juice-shop.answer.json");

export function appKeys() {
  const real = loadKeys().map((k) => ({ ...k, split: APP_SPLIT[k.fixture] ?? "dev" }));
  const juice = readJson(juiceKeyFile);
  return [...real, { ...juice, split: APP_SPLIT["juice-shop"] }];
}

/** Clone the app at its pinned commit and write the scanned copy (comments naming the flaw blanked; answer sources left out). */
export function stageApp(key) {
  const src = pinnedClone(`app-${key.fixture}`, key.repo, key.sha);
  const root = mkdtempSync(join(tmpdir(), "0-cmp-app-"));
  const folder = join(root, "app");
  mkdirSync(folder, { recursive: true });
  const stats = buildCopy(src, key, folder);
  // Marker comments that name the challenge (Juice Shop) are cut, keeping every line number.
  if (key.scrubPattern) {
    const cut = new RegExp(`\\s*(//|#|<!--|/\\*)[^\\n]*${key.scrubPattern}[^\\n]*$`);
    for (const rel of listScanFiles(folder, [])) {
      const file = join(folder, rel);
      const raw = readFileSync(file);
      if (raw.includes(0) || !raw.includes(key.scrubPattern)) continue;
      writeFileSync(file, raw.toString("utf8").split("\n").map((l) => (l.includes(key.scrubPattern) ? l.replace(cut, "") : l)).join("\n"));
    }
  }
  return { root, folder, stats };
}

export const listDir = (d) => (existsSync(d) ? readdirSync(d) : []);
export { writeFileSync };
