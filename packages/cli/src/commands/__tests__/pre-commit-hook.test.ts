// The pre-commit hook in .pre-commit-hooks.yaml, run the way pre-commit runs it on a fixture repository: the staged
// files that match `files` are passed to `entry`. pre-commit itself is not needed; its selection is reproduced here.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { registerSbomCommand, type SbomDeps } from "../sbom.js";

const root = resolve(import.meta.dirname, "../../../../..");
interface Hook { id: string; entry: string; language: string; pass_filenames: boolean; files: string }
const hooks = parse(readFileSync(join(root, ".pre-commit-hooks.yaml"), "utf8")) as Hook[];
const hook = hooks.find(item => item.id === "0security-scan-models")!;
// pre-commit uses Python regexes; the only Python-only syntax in ours is the leading (?i) flag.
const files = new RegExp(hook.files.replace(/^\(\?i\)/, ""), hook.files.startsWith("(?i)") ? "i" : "");

const dirs: string[] = [];
afterEach(() => { process.exitCode = undefined; dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
};

/** Runs the hook's entry on the staged files of `repo`; returns the exit code and the text printed. */
async function runHook(repo: string): Promise<{ code: number; out: string; passed: string[] }> {
  const staged = git(repo, "diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR").split("\0").filter(Boolean);
  const passed = staged.filter(name => files.test(name));
  if (!passed.length) return { code: 0, out: "", passed };
  const [binary, ...args] = hook.entry.split(" ");
  expect(binary).toBe("0security");
  const out: string[] = [];
  const deps: SbomDeps = { out: text => out.push(text), err: text => out.push(text), write: () => undefined, read: () => "" };
  const program = new Command().exitOverride();
  registerSbomCommand(program, deps);
  process.exitCode = undefined;
  await program.parseAsync(["node", "0security", ...args, ...passed.map(name => join(repo, name))]);
  return { code: Number(process.exitCode ?? 0), out: out.join("\n"), passed };
}

describe(".pre-commit-hooks.yaml", () => {
  it("declares a system hook that passes file names", () => {
    expect(hook).toMatchObject({ language: "system", pass_filenames: true });
    expect(hook.entry).toBe("0security sbom scan-models --only-model-files");
  });

  it("matches model files and their configs, not source code", () => {
    for (const name of ["model.pkl", "w/model.PT", "a.safetensors", "m.gguf", "x.tar.gz", "m/saved_model.pb", "m/config.json", "m/tokenizer_config.json", "params.yaml", "m/README.md"]) expect(files.test(name), name).toBe(true);
    for (const name of ["src/app.ts", "package.json", "docs/guide.md", "model.pkl.txt"]) expect(files.test(name), name).toBe(false);
  });

  it("fails a commit that stages a dangerous pickle and passes a clean one", async () => {
    const repo = mkdtempSync(join(tmpdir(), "0-precommit-")); dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, "models"));
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "models/ok.pkl"), "N.");
    writeFileSync(join(repo, "src/app.ts"), "export {};\n");
    writeFileSync(join(repo, "README.md"), "# project\n");
    git(repo, "add", "-A");
    const clean = await runHook(repo);
    expect(clean.passed).toEqual(["README.md", "models/ok.pkl"]);
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("1 path of 2 given is a model file or folder"); // the repository README has no model next to it
    git(repo, "commit", "-qm", "init");

    writeFileSync(join(repo, "models/evil.pkl"), "cos\nsystem\n(S'echo x'\ntR.");
    git(repo, "add", "-A");
    const bad = await runHook(repo);
    expect(bad.passed).toEqual(["models/evil.pkl"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("dangerous: os.system");
  });
});
