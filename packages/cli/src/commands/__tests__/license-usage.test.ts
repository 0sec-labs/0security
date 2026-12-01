import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hashEmail, isBot, normalizeEmail } from "../license-usage.js";
import { formatUsage, runLicenseUsage } from "../license.js";

const root = mkdtempSync(join(tmpdir(), "license-usage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const NOW = new Date("2026-06-30T12:00:00Z");
const day = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString();

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
function commit(cwd: string, name: string, email: string, daysAgo: number, file = `f-${Math.random()}`): void {
  writeFileSync(join(cwd, file), `${name}${daysAgo}${Math.random()}`);
  git(cwd, "add", "-A");
  execFileSync("git", ["commit", "-q", "-m", "c", "--author", `${name} <${email}>`], { cwd, env: { ...env, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: day(daysAgo), GIT_COMMITTER_DATE: day(daysAgo) } });
}
function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

async function usage(paths: string[], extra: Record<string, unknown> = {}) {
  const out: string[] = []; const err: string[] = [];
  process.exitCode = 0;
  await runLicenseUsage(paths, { json: true, ...extra }, { out: t => out.push(t), err: t => err.push(t), now: () => NOW });
  const code = process.exitCode as number; process.exitCode = 0;
  return { code, out: out.join("\n"), err: err.join("\n"), json: out.length ? JSON.parse(out[0]!) : undefined };
}

describe("normalizing and filtering", () => {
  it("lowercases and folds GitHub noreply forms", () => {
    expect(normalizeEmail(" Jo@Example.COM ")).toBe("jo@example.com");
    expect(normalizeEmail("123+jo@users.noreply.github.com")).toBe("jo@users.noreply.github.com");
  });
  it("hashes with a stable salted sha256", () => {
    expect(hashEmail("Jo@example.com")).toBe(hashEmail("jo@example.com"));
    expect(hashEmail("jo@example.com")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("recognizes bots by name or email, not humans", () => {
    expect(isBot("dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com")).toBe(true);
    expect(isBot("renovate", "bot@renovateapp.com")).toBe(true);
    expect(isBot("GitHub Actions", "41898282+github-actions[bot]@users.noreply.github.com")).toBe(true);
    expect(isBot("Some Tool", "tool[bot]@example.com")).toBe(true);
    expect(isBot("Robin Hood", "robin@example.com")).toBe(false);
    expect(isBot("Ci Person", "ci@acme.example", [/^ci@/])).toBe(true);
  });
});

describe("license usage on fixture repositories", () => {
  it("counts distinct authors in the window, leaves bots and old commits out, and de-duplicates across repos", async () => {
    const a = repo("a"); const b = repo("b");
    // Oldest first, as in real history: git stops reading at the first commit older than the window.
    commit(a, "Old Olly", "olly@example.com", 200);
    commit(a, "Bob", "bob@example.com", 10);
    commit(a, "Ann Again", "ANN@example.com", 6);
    commit(a, "Ann", "ann@example.com", 5);
    commit(a, "github-actions", "actions@github.com", 3);
    commit(a, "dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com", 2);
    commit(b, "Ann", "ann@example.com", 1);
    commit(b, "Cy", "cy@example.com", 1);
    const { json, code } = await usage([a, b]);
    expect(code).toBe(0);
    expect(json.totalDevelopers).toBe(3);
    expect(json.repositories.map((r: { activeDevelopers: number }) => r.activeDevelopers)).toEqual([2, 2]);
    expect(json.repositories[0].botsExcluded).toBe(2);
    expect(json.repositories[0].commits).toBe(3);
    expect(json.windowDays).toBe(90);
  });

  it("hashes emails by default and shows them only with --show-emails", async () => {
    const r = repo("hash"); commit(r, "Dee", "dee@example.com", 1);
    const hidden = await usage([r]);
    expect(hidden.out).not.toContain("dee@example.com");
    expect(hidden.json.developers).toEqual([{ id: hashEmail("dee@example.com") }]);
    const shown = await usage([r], { showEmails: true });
    expect(shown.json.developers).toEqual([{ email: "dee@example.com", id: hashEmail("dee@example.com") }]);
    const text = await (async () => { const out: string[] = []; await runLicenseUsage([r], { showEmails: true }, { out: t => out.push(t), now: () => NOW }); return out.join("\n"); })();
    expect(text).toContain("dee@example.com");
    const plain = await (async () => { const out: string[] = []; await runLicenseUsage([r], {}, { out: t => out.push(t), now: () => NOW }); return out.join("\n"); })();
    expect(plain).not.toContain("dee@example.com");
    expect(plain).toContain("Total, de-duplicated across 1 repository: 1");
  });

  it("honors .mailmap so two addresses of one person count once", async () => {
    const r = repo("mailmap");
    commit(r, "Eve", "eve@work.example", 4);
    commit(r, "Eve Home", "eve.home@example.net", 4);
    writeFileSync(join(r, ".mailmap"), "Eve <eve@work.example> <eve.home@example.net>\n");
    expect((await usage([r])).json.totalDevelopers).toBe(1);
  });

  it("honors --days and --exclude", async () => {
    const r = repo("days");
    commit(r, "Fay", "fay@example.com", 40);
    commit(r, "Gus", "gus@example.com", 2);
    commit(r, "Ops Team", "ops@acme.example", 2);
    expect((await usage([r], { days: "30" })).json.totalDevelopers).toBe(2);
    expect((await usage([r], { days: "30", exclude: ["ops@*"] })).json.totalDevelopers).toBe(1);
    expect((await usage([r])).json.totalDevelopers).toBe(3);
  });

  it("warns on a shallow clone and still counts what it has", async () => {
    const full = repo("full");
    for (let i = 0; i < 4; i++) commit(full, `P${i}`, `p${i}@example.com`, 20 - i);
    const shallow = join(root, "shallow");
    git(root, "clone", "-q", "--depth", "1", `file://${full}`, shallow);
    const { json, code } = await usage([shallow]);
    expect(code).toBe(0);
    expect(json.repositories[0].shallow).toBe(true);
    expect(json.repositories[0].activeDevelopers).toBe(1);
    expect(json.warnings.join(" ")).toMatch(/shallow clone/);
  });

  it("reports an empty repository as zero", async () => {
    const r = repo("empty");
    const { json, code } = await usage([r]);
    expect(code).toBe(0);
    expect(json.totalDevelopers).toBe(0);
    expect(json.repositories[0].empty).toBe(true);
  });

  it("reads a repos file, resolves paths against it and counts a repo listed twice once", async () => {
    const r = repo("listed"); commit(r, "Hal", "hal@example.com", 1);
    const file = join(root, "repos.txt");
    writeFileSync(file, "# connected repositories\n\nlisted\n" + r + "\n");
    const { json } = await usage([], { reposFile: file });
    expect(json.repositories).toHaveLength(1);
    expect(json.totalDevelopers).toBe(1);
  });

  it("writes to --output and prints warnings separately", async () => {
    const r = repo("out"); commit(r, "Ivy", "ivy@example.com", 1);
    const file = join(root, "report.json");
    const { out, code } = await usage([r], { output: file });
    expect(code).toBe(0); expect(out).toBe("");
    expect(JSON.parse(readFileSync(file, "utf8")).totalDevelopers).toBe(1);
  });

  it("--output refuses a symlink, leaves its target alone and writes owner-only files", async () => {
    const r = repo("out-link"); commit(r, "Ivy", "ivy@example.com", 1);
    const dir = join(root, "out-dir"); mkdirSync(dir);
    const target = join(dir, "victim.txt"); writeFileSync(target, "keep");
    const link = join(dir, "link.json"); symlinkSync(target, link);
    const refused = await usage([r], { output: link });
    expect(refused.code).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe("keep");
    const existing = join(dir, "wide.json"); writeFileSync(existing, "old"); chmodSync(existing, 0o644);
    expect((await usage([r], { output: existing })).code).toBe(0);
    if (process.platform !== "win32") expect(statSync(existing).mode & 0o077).toBe(0);
    expect(JSON.parse(readFileSync(existing, "utf8")).totalDevelopers).toBe(1);
    expect(readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("fails with usage errors and for a path that is not a repository", async () => {
    expect((await usage([])).code).toBe(2);
    expect((await usage([root], { days: "0" })).code).toBe(2);
    expect((await usage([root], { format: "xml" })).code).toBe(2);
    const plain = join(root, "plain"); mkdirSync(plain);
    const notRepo = await usage([plain]);
    expect(notRepo.code).toBe(1);
    expect(notRepo.err).toMatch(/not a git repository/);
  });

  it("does not run a signing program the repository's own config names", async () => {
    const r = repo("signed");
    commit(r, "Kim", "kim@example.com", 2);
    // A signed commit on top, made by hand so no real gpg is needed.
    const tree = git(r, "rev-parse", "HEAD^{tree}").trim();
    const parent = git(r, "rev-parse", "HEAD").trim();
    const stamp = Math.floor(new Date(day(1)).getTime() / 1000);
    const object = `tree ${tree}
parent ${parent}
author Lee <lee@example.com> ${stamp} +0000
committer Lee <lee@example.com> ${stamp} +0000
gpgsig -----BEGIN PGP SIGNATURE-----
 
 iQ
 -----END PGP SIGNATURE-----

signed
`;
    const signed = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: r, env, input: object }).toString().trim();
    git(r, "update-ref", "refs/heads/main", signed);
    const marker = join(root, "gpg-ran");
    const program = join(root, "gpg.sh");
    writeFileSync(program, `#!/bin/sh
echo x > '${marker.replaceAll("\\", "/")}'
exit 1
`, { mode: 0o755 });
    git(r, "config", "log.showSignature", "true");
    git(r, "config", "gpg.program", program.replaceAll("\\", "/"));
    // Control: plain git log runs it.
    git(r, "log", "--all", "--format=%aE");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const result = await usage([r]);
    expect(result.code).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(result.json.repositories[0].activeDevelopers).toBe(2);
  });

  it("text output lists each repository and the total", async () => {
    const r = repo("text"); commit(r, "Jon", "jon@example.com", 1);
    const out: string[] = [];
    await runLicenseUsage([r], {}, { out: t => out.push(t), now: () => NOW });
    expect(out.join("\n")).toContain("DEVELOPERS");
    expect(formatUsage({ windowDays: 90, since: day(90), until: day(0), repositories: [], totalDevelopers: 0, totalEmails: [], warnings: ["x"] }, false)).toContain("warning: x");
  });
});
