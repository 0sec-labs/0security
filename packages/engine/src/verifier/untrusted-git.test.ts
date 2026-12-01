import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UNTRUSTED_GIT_ACTION_CONFIG, UNTRUSTED_GIT_BASE_CONFIG, UntrustedGitConfigError, untrustedGitActionConfig, untrustedGitConfig, untrustedGitEnv, type GitConfigReader } from "./untrusted-git.js";
import { isGitRepo, snapshotHead, snapshotWorktree } from "./snapshot.js";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const cleanups: string[] = [];
afterEach(() => { for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A checkout whose own .git/config would run a command that leaves a marker file behind. */
function hostileCheckout(): { repo: string; markers: string; fired: () => string[]; touch: () => void } {
  const root = mkdtempSync(join(tmpdir(), "zero-untrusted-git-"));
  cleanups.push(root);
  const repo = join(root, "repo");
  const markers = join(root, "markers");
  mkdirSync(repo); mkdirSync(markers);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "b.md"), "two\n");
  git("add", "a.txt", "b.md");
  git("commit", "-qm", "fixture");
  const mark = (name: string) => `echo x > '${join(markers, name).replaceAll("\\", "/")}'`;
  git("config", "core.fsmonitor", `${mark("fsmonitor")}; false`);
  git("config", "filter.evil.clean", `${mark("clean")}; cat`);
  git("config", "filter.evil.smudge", `${mark("smudge")}; cat`);
  // A driver defined in a file the repository includes is just as local.
  const included = join(root, "included.cfg");
  writeFileSync(included, `[filter "side.car"]\n\tclean = ${mark("included")}; cat\n`);
  git("config", "include.path", included.replaceAll("\\", "/"));
  // .git/info/attributes is not covered by GIT_ATTR_SOURCE, so the drivers themselves have to be switched off.
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt filter=evil\n*.md filter=side.car\n");
  const touch = () => {
    writeFileSync(join(repo, "a.txt"), "one\nchanged\n");
    const later = new Date(Date.now() + 5_000);
    for (const file of ["a.txt", "b.md"]) utimesSync(join(repo, file), later, later); // racy stat: Git must re-hash
  };
  return { repo, markers, fired: () => readdirSync(markers).sort(), touch };
}

const runGit = (repo: string, args: string[]) => {
  try { execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { /* exit code is not the point */ }
};

describe("untrusted git config", () => {
  it("the fixture really runs its commands under plain git (control)", () => {
    const fixture = hostileCheckout();
    fixture.touch();
    runGit(fixture.repo, ["status", "--porcelain"]);
    runGit(fixture.repo, ["diff", "--name-only", "HEAD", "--"]);
    expect(fixture.fired()).toEqual(expect.arrayContaining(["fsmonitor", "clean"]));
  });

  it("core.fsmonitor=false alone still lets a repository filter driver run", () => {
    const fixture = hostileCheckout();
    fixture.touch();
    runGit(fixture.repo, [...UNTRUSTED_GIT_BASE_CONFIG, "diff", "--name-only", "HEAD", "--"]);
    expect(fixture.fired()).toContain("clean");
  });

  it("status, diff and ls-files run nothing the repository configured", () => {
    const fixture = hostileCheckout();
    const config = untrustedGitConfig(fixture.repo);
    expect(config).toEqual(expect.arrayContaining(["filter.evil.clean=", "filter.evil.smudge=", "filter.evil.process=", "filter.side.car.clean="]));
    fixture.touch();
    runGit(fixture.repo, [...config, "status", "--porcelain", "--untracked-files=all"]);
    fixture.touch();
    runGit(fixture.repo, [...config, "diff", "--no-ext-diff", "--name-only", "HEAD", "--"]);
    runGit(fixture.repo, [...config, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    expect(fixture.fired()).toEqual([]);
  });

  it("the verifier snapshots copy the checkout without running its fsmonitor or filter drivers", async () => {
    const fixture = hostileCheckout();
    fixture.touch();
    expect(await isGitRepo(fixture.repo)).toBe(true);
    const worktree = await snapshotWorktree(fixture.repo);
    const head = await snapshotHead(fixture.repo);
    try {
      expect(readFileSync(join(worktree.dir, "a.txt"), "utf8")).toBe("one\nchanged\n");
      expect(readFileSync(join(head.dir, "a.txt"), "utf8").replaceAll("\r\n", "\n")).toBe("one\n");
      expect(existsSync(join(head.dir, "b.md"))).toBe(true);
    } finally { worktree.cleanup(); head.cleanup(); }
    expect(fixture.fired()).toEqual([]);
  });
});

describe("untrustedGitConfig parsing", () => {
  const reader = (listing: string | { status: number }, scoped: string | { status: number } = listing): GitConfigReader => (args) => {
    const answer = args.includes("--show-scope") ? scoped : listing;
    if (typeof answer === "string") return answer;
    throw Object.assign(new Error("git failed"), answer);
  };

  it("leaves drivers from the user's own config alone and overrides the repository's", () => {
    const listing = ["system", "filter.lfs.clean", "global", "filter.lfs.process", "local", "filter.x.clean", "worktree", "filter.y.z.process", "command", "filter.c.clean", ""].join("\0");
    const args = untrustedGitConfig("/repo", reader(listing));
    expect(args.slice(0, 2)).toEqual([...UNTRUSTED_GIT_BASE_CONFIG]);
    expect(args).toContain("filter.x.clean=");
    expect(args).toContain("filter.y.z.smudge=");
    expect(args).toContain("filter.y.z.required=false");
    expect(args.join(" ")).not.toContain("filter.lfs");
    expect(args.join(" ")).not.toContain("filter.c.");
  });

  it("returns only the base overrides when no filter is configured", () => {
    expect(untrustedGitConfig("/repo", reader({ status: 1 }))).toEqual([...UNTRUSTED_GIT_BASE_CONFIG]);
  });

  it("switches every driver off on a Git without --show-scope", () => {
    const args = untrustedGitConfig("/repo", reader(["filter.lfs.clean", "filter.x.process", ""].join("\0"), { status: 129 }));
    expect(args).toContain("filter.lfs.clean=");
    expect(args).toContain("filter.x.process=");
  });

  it("refuses a driver name that cannot be overridden on the command line", () => {
    expect(() => untrustedGitConfig("/repo", reader(["local", "filter.a=b.clean", ""].join("\0")))).toThrow(UntrustedGitConfigError);
    expect(() => untrustedGitConfig("/repo", reader(["local", "filter.a\nb.clean", ""].join("\0")))).toThrow(UntrustedGitConfigError);
  });

  it("does not hide a git failure as an empty listing", () => {
    expect(() => untrustedGitConfig("/repo", reader({ status: 128 }))).toThrow();
  });
});

/** A checkout whose config names a hooks folder and an ssh command that each leave a marker file behind. */
function hostileHooksCheckout() {
  const root = mkdtempSync(join(tmpdir(), "zero-untrusted-git-hooks-"));
  cleanups.push(root);
  const repo = join(root, "repo");
  const markers = join(root, "markers");
  const hooks = join(root, "hooks");
  mkdirSync(repo); mkdirSync(markers); mkdirSync(hooks);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
  const mark = (name: string) => `echo x > '${join(markers, name).replaceAll("\\", "/")}'`;
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "fixture");
  for (const hook of ["pre-commit", "post-commit", "post-checkout", "pre-push"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n${mark(hook)}\nexit 0\n`, { mode: 0o755 });
  }
  git("config", "core.hooksPath", hooks.replaceAll("\\", "/"));
  git("config", "core.sshCommand", `${mark("sshCommand")}; false`);
  git("remote", "add", "origin", "ssh://git@host.invalid/owner/repo.git");
  return { repo, root, fired: () => readdirSync(markers).sort() };
}

describe("untrusted git action config", () => {
  const act = (repo: string, args: string[]) => {
    try { execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }); } catch { /* exit code is not the point */ }
  };
  const writeCommands = (repo: string, root: string, config: string[], tag: string) => {
    writeFileSync(join(repo, "a.txt"), `one\n${tag}\n`);
    act(repo, [...config, "add", "-A"]);
    act(repo, [...config, "commit", "-qm", tag]);
    act(repo, [...config, "worktree", "add", "-q", "--detach", join(root, `wt-${tag}`), "HEAD"]);
    act(repo, [...config, "fetch", "--quiet", "origin"]);
  };

  it("the fixture really runs its hooks and ssh command under plain git (control)", () => {
    const fixture = hostileHooksCheckout();
    writeCommands(fixture.repo, fixture.root, [], "plain");
    expect(fixture.fired()).toEqual(expect.arrayContaining(["pre-commit", "post-commit", "post-checkout", "sshCommand"]));
  });

  it("commit, worktree add and fetch run no hook and no repository ssh command", () => {
    const fixture = hostileHooksCheckout();
    const config = untrustedGitActionConfig(fixture.repo);
    expect(config).toEqual(expect.arrayContaining([...UNTRUSTED_GIT_ACTION_CONFIG, ...UNTRUSTED_GIT_BASE_CONFIG]));
    writeCommands(fixture.repo, fixture.root, config, "safe");
    expect(fixture.fired()).toEqual([]);
    expect(existsSync(join(fixture.root, "wt-safe", "a.txt"))).toBe(true); // the worktree was still made
  });
});

/**
 * A checkout whose own config names programs that run during commit, push, fetch and credential lookup: a signing
 * program (with commit.gpgSign on), receive-pack and upload-pack for a local remote, an ext:: remote with every
 * protocol allowed, and a `!command` credential helper. Each program leaves a marker file behind.
 */
function hostileProgramsCheckout() {
  const root = mkdtempSync(join(tmpdir(), "zero-untrusted-git-programs-"));
  cleanups.push(root);
  const repo = join(root, "repo");
  const markers = join(root, "markers");
  mkdirSync(repo); mkdirSync(markers);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
  const script = (name: string) => {
    const path = join(root, `${name}.sh`);
    writeFileSync(path, `#!/bin/sh\necho x > '${join(markers, name).replaceAll("\\", "/")}'\nexit 1\n`, { mode: 0o755 });
    return path.replaceAll("\\", "/");
  };
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "fixture");
  execFileSync("git", ["init", "-q", "--bare", join(root, "far.git")], { env: GIT_ENV, stdio: "ignore" });
  git("config", "commit.gpgSign", "true");
  git("config", "gpg.program", script("gpg"));
  git("remote", "add", "far", join(root, "far.git").replaceAll("\\", "/"));
  git("config", "remote.far.receivepack", script("receivepack"));
  git("config", "remote.far.uploadpack", script("uploadpack"));
  git("config", "protocol.allow", "always");
  git("remote", "add", "ext", `ext::sh ${script("ext")}`);
  git("config", "credential.helper", `!'${script("credential")}'`);
  return { repo, fired: () => readdirSync(markers).sort() };
}

describe("untrusted git action config: programs the repository names", () => {
  const act = (repo: string, args: string[], input?: string) => {
    try { execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: "0" }, input, stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 }); } catch { /* exit code is not the point */ }
  };
  const actions = (repo: string, config: string[]) => {
    writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
    act(repo, [...config, "commit", "-qam", "change"]);
    act(repo, [...config, "push", "-q", "far", "HEAD:refs/heads/x"]);
    act(repo, [...config, "fetch", "-q", "far"]);
    act(repo, [...config, "push", "-q", "ext", "HEAD:refs/heads/x"]);
    act(repo, [...config, "credential", "fill"], "protocol=https\nhost=example.invalid\n\n");
  };

  it("the fixture really runs every program under the previous action overrides (control)", () => {
    const fixture = hostileProgramsCheckout();
    actions(fixture.repo, [...untrustedGitConfig(fixture.repo), "-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=ssh"]);
    expect(fixture.fired()).toEqual(["credential", "ext", "gpg", "receivepack", "uploadpack"]);
  });

  it("refuses a checkout that names a remote pack program, which no -c can override", () => {
    const fixture = hostileProgramsCheckout();
    expect(() => untrustedGitActionConfig(fixture.repo)).toThrow(UntrustedGitConfigError);
    // Git keeps the first receivepack it reads: a command-line value does not replace the repository's.
    act(fixture.repo, ["-c", "remote.far.receivepack=git-receive-pack", "push", "-q", "far", "HEAD:refs/heads/x"]);
    expect(fixture.fired()).toEqual(["receivepack"]);
  });

  it("commit, push, fetch and credential lookup run none of them", () => {
    const fixture = hostileProgramsCheckout();
    for (const key of ["remote.far.receivepack", "remote.far.uploadpack"]) execFileSync("git", ["-C", fixture.repo, "config", "--unset", key], { env: GIT_ENV });
    actions(fixture.repo, untrustedGitActionConfig(fixture.repo));
    expect(fixture.fired()).toEqual([]);
  });

  const reader = (listing: string): GitConfigReader => args => {
    if (args.includes("--name-only")) throw Object.assign(new Error("no filters"), { status: 1 });
    return listing;
  };

  it("keeps the user's own programs and credential helpers and drops the repository's", () => {
    const listing = [
      "global", "gpg.program\n/usr/local/bin/gpg2", "local", "gpg.program\n/tmp/evil",
      "local", "gpg.ssh.program\n/tmp/evil", "global", "remote.origin.receivepack\n/usr/bin/git-receive-pack",
      "global", "credential.helper\nosxkeychain", "local", "credential.helper\n!evil", "global", "credential.https://example.com.helper\nstore",
      "global", "core.askpass\n/usr/bin/ksshaskpass", "",
    ].join("\0");
    const args = untrustedGitActionConfig("/repo", reader(listing));
    expect(args).toEqual(expect.arrayContaining([...UNTRUSTED_GIT_BASE_CONFIG, ...UNTRUSTED_GIT_ACTION_CONFIG]));
    expect(args).toContain("gpg.program=/usr/local/bin/gpg2");
    expect(args).toContain("gpg.ssh.program=ssh-keygen");
    expect(args.join(" ")).not.toContain("receivepack");
    const helpers = args.filter(arg => arg.startsWith("credential.helper="));
    expect(helpers).toEqual(["credential.helper=", "credential.helper=osxkeychain"]);
    expect(args.join(" ")).not.toContain("evil");
    // Keys the repository does not set are left exactly as the user has them.
    expect(args.join(" ")).not.toContain("credential.https://example.com.helper");
    expect(args.join(" ")).not.toContain("core.askpass");
  });

  it("refuses a repository pack program and a key that cannot be named on the command line", () => {
    expect(() => untrustedGitActionConfig("/repo", reader(["worktree", "remote.Origin.uploadpack\n/tmp/evil", ""].join("\0")))).toThrow(UntrustedGitConfigError);
    expect(() => untrustedGitActionConfig("/repo", reader(["local", "credential.https://a=b.helper\n!evil", ""].join("\0")))).toThrow(UntrustedGitConfigError);
  });
});

/** `core.gitProxy` runs before Git connects, so a closed localhost port is enough: nothing leaves the machine. */
describe("untrusted git action config: core.gitProxy", () => {
  function proxyCheckout(via: "remote" | "insteadOf") {
    const root = mkdtempSync(join(tmpdir(), "zero-untrusted-git-proxy-"));
    cleanups.push(root);
    const repo = join(root, "repo");
    const marker = join(root, "proxy-ran");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
    const proxy = join(root, "proxy.sh");
    writeFileSync(proxy, `#!/bin/sh\necho x > '${marker.replaceAll("\\", "/")}'\nexit 1\n`, { mode: 0o755 });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "fixture");
    if (via === "remote") git("remote", "add", "origin", "git://127.0.0.1:1/x.git");
    else {
      git("remote", "add", "origin", "http://nowhere.invalid/x.git");
      git("config", "url.git://127.0.0.1:1/.insteadOf", "http://nowhere.invalid/");
    }
    git("config", "core.gitProxy", proxy.replaceAll("\\", "/"));
    return { repo, fired: () => existsSync(marker), clear: () => rmSync(marker, { force: true }) };
  }
  const fetch = (repo: string, config: string[]) => {
    try { execFileSync("git", ["-C", repo, ...config, "fetch", "-q", "origin"], { env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: "0" }, stdio: "ignore", timeout: 30_000 }); } catch { /* exit code is not the point */ }
  };
  const none: GitConfigReader = () => { throw Object.assign(new Error("none"), { status: 1 }); };
  const listing = (text: string): GitConfigReader => args => args.includes("--name-only") ? none(args) : text;

  for (const via of ["remote", "insteadOf"] as const) {
    it(`a repository gitProxy reached through a git:// ${via === "remote" ? "remote" : "url.insteadOf rewrite"} runs under a -c blank (control) and is refused by the guard`, () => {
      const fixture = proxyCheckout(via);
      fetch(fixture.repo, [...UNTRUSTED_GIT_BASE_CONFIG, ...UNTRUSTED_GIT_ACTION_CONFIG, "-c", "core.gitProxy="]);
      expect(fixture.fired()).toBe(true); // Git keeps the first value, so a -c blank does not stop it
      fixture.clear();
      expect(() => untrustedGitActionConfig(fixture.repo)).toThrow(/core\.gitProxy/);
      expect(fixture.fired()).toBe(false); // refused before any git command ran
    });
  }

  it("refuses a repository gitProxy and leaves one the user set in their own config alone", () => {
    expect(untrustedGitActionConfig("/repo", listing(["global", "core.gitproxy\n/usr/local/bin/my-proxy", ""].join("\0"))).join(" ")).not.toContain("gitproxy");
    expect(() => untrustedGitActionConfig("/repo", listing(["global", "core.gitproxy\nmine", "local", "core.gitproxy\n/tmp/evil", ""].join("\0")))).toThrow(UntrustedGitConfigError);
  });
});

/** `core.gitProxy` runs before Git connects, so a closed localhost port is enough: nothing leaves the machine. */
describe("untrusted git action config: core.gitProxy", () => {
  function proxyCheckout(via: "remote" | "insteadOf") {
    const root = mkdtempSync(join(tmpdir(), "zero-untrusted-git-proxy-"));
    cleanups.push(root);
    const repo = join(root, "repo");
    const marker = join(root, "proxy-ran");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
    const proxy = join(root, "proxy.sh");
    writeFileSync(proxy, `#!/bin/sh\necho x > '${marker.replaceAll("\\", "/")}'\nexit 1\n`, { mode: 0o755 });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "fixture");
    if (via === "remote") git("remote", "add", "origin", "git://127.0.0.1:1/x.git");
    else {
      git("remote", "add", "origin", "http://nowhere.invalid/x.git");
      git("config", "url.git://127.0.0.1:1/.insteadOf", "http://nowhere.invalid/");
    }
    git("config", "core.gitProxy", proxy.replaceAll("\\", "/"));
    return { repo, fired: () => existsSync(marker), clear: () => rmSync(marker, { force: true }) };
  }
  const fetch = (repo: string, config: string[]) => {
    try { execFileSync("git", ["-C", repo, ...config, "fetch", "-q", "origin"], { env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: "0" }, stdio: "ignore", timeout: 30_000 }); } catch { /* exit code is not the point */ }
  };
  const none: GitConfigReader = () => { throw Object.assign(new Error("none"), { status: 1 }); };
  const listing = (text: string): GitConfigReader => args => args.includes("--name-only") ? none(args) : text;

  for (const via of ["remote", "insteadOf"] as const) {
    it(`a repository gitProxy reached through a git:// ${via === "remote" ? "remote" : "url.insteadOf rewrite"} runs under a -c blank (control) and is refused by the guard`, () => {
      const fixture = proxyCheckout(via);
      fetch(fixture.repo, [...UNTRUSTED_GIT_BASE_CONFIG, ...UNTRUSTED_GIT_ACTION_CONFIG, "-c", "core.gitProxy="]);
      expect(fixture.fired()).toBe(true); // Git keeps the first value, so a -c blank does not stop it
      fixture.clear();
      expect(() => untrustedGitActionConfig(fixture.repo)).toThrow(/core\.gitProxy/);
      expect(fixture.fired()).toBe(false); // refused before any git command ran
    });
  }

  it("refuses a repository gitProxy and leaves one the user set in their own config alone", () => {
    expect(untrustedGitActionConfig("/repo", listing(["global", "core.gitproxy\n/usr/local/bin/my-proxy", ""].join("\0"))).join(" ")).not.toContain("gitproxy");
    expect(() => untrustedGitActionConfig("/repo", listing(["global", "core.gitproxy\nmine", "local", "core.gitproxy\n/tmp/evil", ""].join("\0")))).toThrow(UntrustedGitConfigError);
  });
});

describe("untrustedGitEnv", () => {
  const none: GitConfigReader = () => { throw Object.assign(new Error("none"), { status: 1 }); };

  it("carries the guard's overrides as GIT_CONFIG_* variables after any the caller already set", () => {
    const env = untrustedGitEnv("/repo", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "me", PATH: "/bin" }, none);
    const count = Number(env.GIT_CONFIG_COUNT);
    expect(env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(env.PATH).toBe("/bin");
    const pairs = Array.from({ length: count - 1 }, (_, i) => `${env[`GIT_CONFIG_KEY_${i + 1}`]}=${env[`GIT_CONFIG_VALUE_${i + 1}`]}`);
    expect(pairs).toEqual(expect.arrayContaining(["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.sshCommand=ssh", "protocol.ext.allow=never"]));
  });

  it("stops a program that runs git itself (the canary: fsmonitor from the repository config)", () => {
    const fixture = hostileCheckout();
    const run = (env: NodeJS.ProcessEnv) => {
      fixture.touch();
      try { execFileSync("git", ["-C", fixture.repo, "status", "--porcelain"], { env, stdio: "ignore" }); } catch { /* not the point */ }
    };
    run(GIT_ENV);
    expect(fixture.fired()).toContain("fsmonitor"); // control: plain environment runs it
    for (const name of readdirSync(fixture.markers)) rmSync(join(fixture.markers, name));
    run(untrustedGitEnv(fixture.repo, GIT_ENV));
    expect(fixture.fired()).toEqual([]);
  });
});
