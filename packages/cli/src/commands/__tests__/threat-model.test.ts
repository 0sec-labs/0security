import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OVERVIEW_HEADINGS, OVERVIEW_PATH } from "../../repo-overview.js";
import { checkThreatModel, defaultThreatModelDeps, humanBlocks, pullRequestBody, REQUIRED_HEADINGS, runThreatModel, THREAT_MODEL_BRANCH, type ThreatModelDeps } from "../threat-model.js";

const dirs: string[] = [];
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "tm-test-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

const good = `---\ntitle: Threat model\ngenerated: 2026-01-01\ncommit: abc1234\n---\n# Threat model: app\n${REQUIRED_HEADINGS.map(heading => `## ${heading}\ntext`).join("\n")}\n`;
const finished = { session: { id: "t1", status: "ready" }, usage: { costUsd: 0.02 }, messages: [{ role: "assistant", content: [{ type: "text", text: "Wrote it @someone #12" }] }] };

function fakes(onThread: (workspace: string) => void, git: (args: string[]) => string | Error = () => "") {
  const requests: Array<[string, string, unknown]> = [];
  const gitCalls: string[][] = []; const ghCalls: string[][] = []; const written: Record<string, string> = {};
  const client = {
    request: vi.fn(async (method: string, path: string, body?: unknown) => {
      requests.push([method, path, body]);
      if (method === "PATCH") onThread((body as { workspacePath: string }).workspacePath);
      return method === "GET" ? { snapshot: finished } : { session: { id: "t1" } };
    }),
    dispose: vi.fn(),
  };
  const deps: ThreatModelDeps = {
    open: async () => client as never, err: () => {}, sleep: async () => {}, startConsole: vi.fn(async () => () => {}), out: () => {},
    async git(_cwd, args) { gitCalls.push(args); const result = git(args); if (result instanceof Error) throw result; return result; },
    async gh(_cwd, args) { ghCalls.push(args); return args[1] === "list" ? "[]" : "https://example.test/pr/1\n"; },
    makeTemp: () => folder(), removeTemp: () => {}, writeFile: (path, text) => { written[path] = text; },
    readFile: path => { try { return readFileSync(path, "utf8"); } catch { return undefined; } },
  };
  return { deps, requests, gitCalls, ghCalls, written };
}
const options = (extra: Record<string, unknown> = {}) => ({ budget: "3", timeout: "60", ...extra }) as never;
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

describe("threat model file checks", () => {
  it("accepts the documented structure and names what is missing", () => {
    expect(checkThreatModel(good)).toEqual([]);
    expect(checkThreatModel(undefined)[0]).toMatch(/was not written/);
    expect(checkThreatModel("# no front matter\n## Summary")).toEqual(expect.arrayContaining(["it has no front matter", expect.stringMatching(/missing sections: What matters most/)]));
    expect(checkThreatModel(good.replace("commit: abc1234\n", ""))).toContain("the front matter has no commit");
  });
  it("finds the human-marked blocks", () => {
    const text = "## Actors\n<!-- human -->\nAdmins are staff only.\n\n## Entry points\nx\n<!-- human -->\nkept\n<!-- /human -->\nnot kept";
    expect(humanBlocks(text)).toEqual(["Admins are staff only.", "kept"]);
  });
  it("keeps model text from notifying people in the pull request body", () => {
    const body = pullRequestBody("hi @someone see #12", [], true);
    expect(body).not.toMatch(/@someone/);
    expect(body).not.toMatch(/ #12/);
    expect(body).toContain("--context");
    expect(body).toContain("base branch");
  });
});

describe("0 threat-model", () => {
  it("writes the file in the folder, without git or gh", async () => {
    const dir = folder();
    const { deps, requests, ghCalls } = fakes(workspace => put(join(workspace, ".0", "threat-model.md"), good));
    const outcome = await runThreatModel(dir, options(), deps);
    expect(outcome).toMatchObject({ written: true, changed: true, problems: [] });
    expect(readFileSync(join(dir, ".0", "threat-model.md"), "utf8")).toBe(good);
    const prompt = (requests.find(([, path]) => path.endsWith("/messages"))![2] as { text: string }).text;
    expect(prompt).toContain("`threat-model` skill");
    expect(prompt).toContain("The file does not exist yet");
    expect(ghCalls).toEqual([]);
  });

  it("drafts both defensive documents on Pi without opening a console", async () => {
    const dir = folder();
    const { deps, requests, ghCalls } = fakes(() => { throw new Error("console draft must not run"); });
    const head = "a".repeat(40);
    const body = good.slice(good.indexOf("# Threat model"));
    const overview = `# Repository overview\n${OVERVIEW_HEADINGS.map(heading => `## ${heading}\nunknown: confirm with the team`).join("\n")}\n`;
    const previous = `${good}\n<!-- human -->\nExisting owner: team.\n<!-- /human -->\n`;
    put(join(dir, ".0", "threat-model.md"), previous);
    deps.writeFile = put;
    deps.piDraft = vi.fn(async () => ({
      sourceHead: head, costUsd: 0.02, provider: "openai",
      threatModel: `${body}\n<!-- human -->\nExisting owner: team.\n<!-- /human -->\n`, overview,
    }));
    vi.stubEnv("ZERO_MODEL", "provider-configured-model");
    const outcome = await runThreatModel(dir, options(), deps).finally(() => vi.unstubAllEnvs());
    expect(outcome).toMatchObject({ written: true, changed: true, modelRunner: "pi", sourceHead: head,
      humanSectionsKept: true, costUsd: 0.02, provider: "openai", problems: [], overview: { problems: [] } });
    expect(deps.piDraft).toHaveBeenCalledWith(expect.objectContaining({ previousDraft: previous, overviewPath: OVERVIEW_PATH }));
    expect(vi.mocked(deps.piDraft).mock.calls[0]?.[0].model).toBeUndefined();
    expect(readFileSync(join(dir, ".0", "threat-model.md"), "utf8")).toContain(`commit: ${head}`);
    expect(readFileSync(join(dir, OVERVIEW_PATH), "utf8")).toContain("generator: 0 threat-model");
    expect(requests).toEqual([]);
    expect(ghCalls).toEqual([]);
  });

  it("requires a bounded draft when the operator selects a provider and reasoning effort", async () => {
    const dir = folder();
    const { deps, requests } = fakes(() => { throw new Error("console draft must not run"); });
    deps.piDraft = vi.fn(async () => undefined);
    await expect(runThreatModel(dir, options({ provider: "openai", reasoning: "low" }), deps))
      .rejects.toThrow("requires bounded Pi threat-model drafting");
    expect(deps.piDraft).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai", reasoning: "low" }));
    expect(requests).toEqual([]);
  });

  it("preserves documents and unknown spend when a Pi draft is interrupted", async () => {
    const dir = folder();
    const { deps, requests, ghCalls } = fakes(() => { throw new Error("console draft must not run"); });
    const controller = new AbortController();
    put(join(dir, ".0", "threat-model.md"), good);
    deps.piDraft = vi.fn(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { sourceHead: "b".repeat(40), costUnknown: true as const, error: "No usage receipt." };
    });
    const outcome = await runThreatModel(dir, options({ signal: controller.signal }), deps);
    expect(outcome).toMatchObject({ interrupted: true, changed: false, modelRunner: "pi", costUnknown: true });
    expect(readFileSync(join(dir, ".0", "threat-model.md"), "utf8")).toBe(good);
    expect(requests).toEqual([]);
    expect(ghCalls).toEqual([]);
  });

  it("preserves the current documents and avoids a second run when a metered Pi draft is invalid", async () => {
    const dir = folder();
    const { deps, requests, ghCalls } = fakes(() => { throw new Error("console draft must not run"); });
    const previous = `${good}\n<!-- human -->\nExisting owner: team.\n<!-- /human -->\n`;
    put(join(dir, ".0", "threat-model.md"), previous);
    put(join(dir, OVERVIEW_PATH), "Existing overview");
    deps.writeFile = put;
    deps.piDraft = vi.fn(async () => ({ sourceHead: "b".repeat(40), costUnknown: true as const, error: "No usage receipt." }));
    const outcome = await runThreatModel(dir, options(), deps);
    expect(outcome).toMatchObject({ changed: false, modelRunner: "pi", costUnknown: true, problems: ["No usage receipt."] });
    expect(readFileSync(join(dir, ".0", "threat-model.md"), "utf8")).toBe(previous);
    expect(readFileSync(join(dir, OVERVIEW_PATH), "utf8")).toBe("Existing overview");
    expect(requests).toEqual([]);
    expect(ghCalls).toEqual([]);
  });

  it("reports a malformed file and a human section that was changed", async () => {
    const dir = folder();
    put(join(dir, ".0", "threat-model.md"), `${good}\n<!-- human -->\nAdmins are staff only.\n`);
    const { deps, requests } = fakes(workspace => put(join(workspace, ".0", "threat-model.md"), "# rewritten\n"));
    const outcome = await runThreatModel(dir, options(), deps);
    expect(outcome.humanSectionsKept).toBe(false);
    expect(outcome.problems.join(" ")).toMatch(/no front matter/);
    expect(outcome.problems.join(" ")).toMatch(/human/);
    expect((requests.find(([, path]) => path.endsWith("/messages"))![2] as { text: string }).text).toContain("keep every section marked <!-- human --> unchanged");
  });

  it("with --pr works in a separate work tree on 0/threat-model, commits only that file and opens a pull request", async () => {
    const dir = folder();
    let tree = "";
    const { deps, gitCalls, ghCalls, written } = fakes(workspace => { tree = workspace; put(join(workspace, ".0", "threat-model.md"), good); put(join(workspace, "src", "app.js"), "edited"); }, args => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${dir}\n`;
      if (args[0] === "symbolic-ref") return "origin/main\n";
      if (args[0] === "rev-parse" && args.includes("--quiet")) return new Error("no such ref");
      if (args[0] === "status") return "?? .0/threat-model.md\n M src/app.js\n";
      if (args[0] === "diff") return new Error("changes staged");
      return "";
    });
    const outcome = await runThreatModel(dir, options({ pr: true }), deps);
    expect(tree).not.toBe(dir);
    expect(gitCalls).toContainEqual(["worktree", "add", "--quiet", "-B", THREAT_MODEL_BRANCH, expect.any(String), "origin/main"]);
    expect(gitCalls).toContainEqual(["add", "--", ".0/threat-model.md"]);
    expect(gitCalls.some(args => args.includes("push") && args.some(arg => arg.startsWith("--force")))).toBe(false);
    expect(gitCalls.some(args => args[0] === "worktree" && args[1] === "remove")).toBe(true);
    expect(ghCalls.find(args => args[1] === "create")).toEqual(expect.arrayContaining(["--head", THREAT_MODEL_BRANCH, "--base", "main"]));
    expect(outcome.pullRequest).toEqual({ url: "https://example.test/pr/1", created: true });
    expect(outcome.problems.join(" ")).toMatch(/other file/);
    expect(Object.values(written)[0]).toContain("unknown: confirm with the team");
  });

  it("with --pr builds on the branch's existing commits and opens nothing when the file is malformed", async () => {
    const dir = folder();
    const { deps, gitCalls, ghCalls } = fakes(workspace => put(join(workspace, ".0", "threat-model.md"), "junk"), args => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${dir}\n`;
      if (args[0] === "symbolic-ref") return "origin/main\n";
      if (args[0] === "rev-parse" && args.includes("refs/remotes/origin/0/threat-model")) return "abc\n";
      if (args[0] === "rev-parse" && args.includes("--quiet")) return new Error("no");
      return "";
    });
    const outcome = await runThreatModel(dir, options({ pr: true }), deps);
    expect(gitCalls).toContainEqual(["worktree", "add", "--quiet", "-B", THREAT_MODEL_BRANCH, expect.any(String), `origin/${THREAT_MODEL_BRANCH}`]);
    expect(ghCalls).toEqual([]);
    expect(outcome.changed).toBe(false);
  });

  it("refuses --computer, a bad budget and a missing folder", async () => {
    const { deps } = fakes(() => {});
    await expect(runThreatModel(folder(), options({ computer: "x" }), deps)).rejects.toThrow(/local console/);
    await expect(runThreatModel(folder(), options({ budget: "0" }), deps)).rejects.toThrow(/--budget/);
    await expect(runThreatModel("/no/such/dir", options(), deps)).rejects.toThrow(/not a folder/);
  });

  describe("default output paths stay inside the folder", () => {
    const secret = "outside file\n";
    const outsideFile = () => { const out = folder(); const file = join(out, "target.md"); writeFileSync(file, secret); return { out, file }; };
    const real = (deps: ThreatModelDeps): ThreatModelDeps => ({ ...deps, folderFiles: defaultThreatModelDeps.folderFiles });

    it("writes normally through the real file helpers", async () => {
      const dir = folder();
      const { deps } = fakes(workspace => put(join(workspace, ".0", "threat-model.md"), good));
      const outcome = await runThreatModel(dir, options(), real(deps));
      expect(outcome).toMatchObject({ written: true, problems: [] });
    });

    it("refuses a .0 folder that is a link and leaves the file it points to alone", async () => {
      const dir = folder(); const { out, file } = outsideFile();
      symlinkSync(out, join(dir, ".0"));
      const { deps, requests } = fakes(() => put(join(dir, ".0", "threat-model.md"), good));
      await expect(runThreatModel(dir, options(), real(deps))).rejects.toThrow(/\.0 is a symbolic link/);
      expect(readFileSync(file, "utf8")).toBe(secret);
      expect(requests).toEqual([]);
    });

    it("refuses a threat-model file that is a link and leaves the file it points to alone", async () => {
      const dir = folder(); const { file } = outsideFile();
      mkdirSync(join(dir, ".0"));
      symlinkSync(file, join(dir, ".0", "threat-model.md"));
      const { deps, requests } = fakes(() => {});
      await expect(runThreatModel(dir, options(), real(deps))).rejects.toThrow(/threat-model\.md is a symbolic link/);
      expect(readFileSync(file, "utf8")).toBe(secret);
      expect(requests).toEqual([]);
    });

    it("an explicit --output keeps its own behaviour when .0 is a link", async () => {
      const dir = folder(); const { out } = outsideFile();
      symlinkSync(out, join(dir, ".0"));
      const { deps } = fakes(workspace => put(join(workspace, "THREAT_MODEL.md"), good));
      const outcome = await runThreatModel(dir, options({ output: "THREAT_MODEL.md" }), real(deps));
      expect(outcome.written).toBe(true);
      expect(outcome.notices?.join(" ")).toMatch(/overview was skipped/);
    });

    it("with --pr refuses a link in the work tree", async () => {
      const dir = folder(); const { out, file } = outsideFile();
      const { deps, ghCalls } = fakes(() => {}, args => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${dir}\n`;
        if (args[0] === "symbolic-ref") return "origin/main\n";
        if (args[0] === "rev-parse" && args.includes("--quiet")) return new Error("no such ref");
        if (args[0] === "worktree" && args[1] === "add") { mkdirSync(args[5]!, { recursive: true }); symlinkSync(out, join(args[5]!, ".0")); }
        return "";
      });
      await expect(runThreatModel(dir, options({ pr: true }), real(deps))).rejects.toThrow(/\.0 is a symbolic link/);
      expect(readFileSync(file, "utf8")).toBe(secret);
      expect(ghCalls).toEqual([]);
    });

    it("never writes SECURITY.md through a link", async () => {
      const dir = folder(); const { file } = outsideFile();
      symlinkSync(file, join(dir, "SECURITY.md"));
      const { deps } = fakes(workspace => put(join(workspace, ".0", "threat-model.md"), good));
      await runThreatModel(dir, options(), real(deps));
      expect(lstatSync(join(dir, "SECURITY.md")).isSymbolicLink()).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(secret);
    });
  });
});
