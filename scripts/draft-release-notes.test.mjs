import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommit, draftSection, nextMinor, checkSection, main } from "./draft-release-notes.mjs";
import { parseChangelog, buildNotes } from "./release-notes.mjs";

test("parseCommit reads type, scope, PR numbers and breaking markers", () => {
  assert.deepEqual(parseCommit({ subject: "feat(scan): add --triage (#12, #13)" }), { type: "feat", scope: "scan", summary: "add --triage", prs: [12, 13], breaking: false });
  assert.equal(parseCommit({ subject: "fix!: drop the old flag" }).breaking, true);
  assert.equal(parseCommit({ subject: "fix: x", body: "BREAKING CHANGE: y" }).breaking, true);
  assert.equal(parseCommit({ subject: "Tidy things up" }).type, "other");
});

test("draftSection groups, skips noise, is deterministic and parses back", () => {
  const commits = [
    { subject: "feat(cli): add a thing (#1)", body: "" },
    { subject: "fix: stop the crash (#2)", body: "" },
    { subject: "docs: explain it (#3)", body: "" },
    { subject: "chore(deps): bump x (#4)", body: "" },
    { subject: "Merge pull request #5", body: "" },
    { subject: "chore: release v1.0.0", body: "" },
    { subject: "refactor!: rename the flag (#6)", body: "" },
    { subject: "feat(cli): add a thing (#1)", body: "" },
  ];
  const a = draftSection({ version: "1.0.0", date: "2026-01-02", commits });
  assert.equal(a, draftSection({ version: "1.0.0", date: "2026-01-02", commits }));
  assert.match(a, /^## \[1\.0\.0\] - 2026-01-02\n\n### Added\n\n- Add a thing \(#1\)\n\n### Fixed\n\n- Stop the crash \(#2\)\n\n### Changed\n\n- \*\*BREAKING:\*\* Rename the flag \(#6\)\n\n### Docs/);
  assert.equal((a.match(/Add a thing/g) ?? []).length, 1);
  assert.doesNotMatch(a, /Merge|release v1/);
  const parsed = parseChangelog(a, "1.0.0");
  assert.equal(parsed.date, "2026-01-02");
  assert.deepEqual(Object.keys(parsed.sections), ["Added", "Fixed", "Changed", "Docs", "Internal"]);
  assert.match(buildNotes({ version: "1.0.0", changelog: a }), /Add a thing/);
});

test("nextMinor", () => assert.equal(nextMinor("v0.48.1"), "0.49.0"));

test("checkSection flags missing, empty and unmarked breaking changes; PRs are warnings", () => {
  const commits = [{ subject: "feat: a (#1)", body: "" }, { subject: "fix!: b (#2)", body: "" }];
  assert.equal(checkSection({ section: null, commits }).errors.length, 1);
  const ok = parseChangelog("## [1.0.0] - x\n\n### Added\n\n- thing (#1)\n- **BREAKING:** b (#2)\n", "1.0.0");
  assert.deepEqual(checkSection({ section: ok, commits }), { errors: [], warnings: [] });
  const bad = parseChangelog("## [1.0.0] - x\n\n### Added\n\n- other\n", "1.0.0");
  const r = checkSection({ section: bad, commits });
  assert.equal(r.errors.length, 1);
  assert.equal(r.warnings.length, 2);
});

test("main drafts and checks against a real git repo, offline", () => {
  const dir = mkdtempSync(join(tmpdir(), "drn-"));
  const g = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" });
  g("init", "-q");
  const commit = (m, d) => g("commit", "-q", "--allow-empty", "-m", m, "--date", d);
  commit("chore: start", "2026-01-01T00:00:00Z");
  g("tag", "v1.0.0");
  commit("feat: add widget (#7)", "2026-01-05T00:00:00Z");
  commit("fix: repair gadget (#8)", "2026-01-06T00:00:00Z");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs/CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Widget (#7)\n");
  const out = join(dir, "out.md");
  assert.equal(main(["--root", dir, "--out", out]), 0);
  const text = execFileSync("cat", [out], { encoding: "utf8" });
  assert.match(text, /^## \[1\.1\.0\] - \d{4}-\d\d-\d\d\n\n### Added\n\n- Add widget \(#7\)\n\n### Fixed\n\n- Repair gadget \(#8\)\n$/);
  const origErr = console.error; const seen = [];
  console.error = (m) => seen.push(m);
  try {
    assert.equal(main(["--root", dir, "--check"]), 0);
    assert.match(seen.join("\n"), /warning.*repair gadget/);
    assert.equal(main(["--root", dir, "--check", "--strict"]), 1);
  } finally { console.error = origErr; }
});
