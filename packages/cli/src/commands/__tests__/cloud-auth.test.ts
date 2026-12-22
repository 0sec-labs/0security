import { mkdirSync, mkdtempSync, existsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { DEFAULT_CLOUD_URL, type BrainResult } from "@0/engine";
import { registerLoginCommand, registerRedteamAuthAlias, runAuthLogin, runAuthVerify, runLogout, runWhoami, type AuthDeps } from "../cloud-auth.js";
import { afterHostedCall, deprecatedEnvOnce, noticeOnce, planHosted, resetHostedNotice } from "../redteam-hosted.js";
import { cloudAccountPath, loadCloudAccount } from "../../state/cloud-account.js";
import { UsageError } from "../output.js";

const TOKEN = "free-token-0123456789abcdef";
const ORIGIN = new URL(DEFAULT_CLOUD_URL).origin;

function harness(env: NodeJS.ProcessEnv = {}, answers?: string[]) {
  const home = mkdtempSync(join(tmpdir(), "0-auth-home-"));
  const out: string[] = []; const err: string[] = []; const calls: { url: string; body: unknown }[] = [];
  const queue = [...(answers ?? [])];
  const deps: AuthDeps = {
    out: t => out.push(t), err: t => err.push(t), env: { HOME: home, ...env }, now: () => new Date("2026-12-10T00:00:00Z"),
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      if (url.endsWith("/v1/free/signup")) return new Response(null, { status: 202 });
      return (JSON.parse(String(init.body)) as { code: string }).code === "good-code" ? Response.json({ token: TOKEN, monthlyLimit: 100 }) : Response.json({ message: "wrong code" }, { status: 400 });
    },
    ...(answers !== undefined ? { ask: async () => queue.shift() ?? "" } : {}),
  };
  return { deps, out, err, calls, home };
}

describe("0security login, whoami, logout", () => {
  it("default URL is cloud.0.security with the generation API at /v1/task", () => {
    expect(DEFAULT_CLOUD_URL).toBe("https://cloud.0.security/v1/task");
  });

  it("login sends the code, `login verify <code>` stores the token with mode 0600, whoami shows the limit, logout removes it", async () => {
    const h = harness();
    expect(await runAuthLogin({ email: "dev@example.com" }, h.deps)).toBe(0);
    expect(h.calls).toEqual([{ url: `${ORIGIN}/v1/free/signup`, body: { email: "dev@example.com" } }]);
    expect(h.out.join("\n")).toContain("0security login verify <code>");
    expect(loadCloudAccount(h.home)).toBeUndefined();

    // No --email: the email the code was sent to is remembered.
    expect(await runAuthVerify({ code: "good-code" }, h.deps)).toBe(0);
    expect(h.calls[1]).toEqual({ url: `${ORIGIN}/v1/free/verify`, body: { email: "dev@example.com", code: "good-code" } });
    expect(loadCloudAccount(h.home)).toMatchObject({ email: "dev@example.com", token: TOKEN, monthlyLimit: 100 });
    expect(cloudAccountPath(h.home)).toMatch(/cloud-account\.json$/);
    // Windows has no POSIX permission bits (Node reports 0o666 for any writable file); ACLs protect it there.
    if (process.platform !== "win32") expect(statSync(cloudAccountPath(h.home)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(h.home, ".0", "cloud-login.json"))).toBe(false);
    expect(h.out.join("\n")).not.toContain(TOKEN);

    runWhoami(h.deps);
    expect(h.out.at(-1)).toMatch(/Signed in to 0security Cloud as dev@example.com[\s\S]*Monthly limit: 100[\s\S]*No usage reported yet/);
    expect(h.out.join("\n")).not.toContain(TOKEN);

    runLogout(h.deps);
    expect(h.out.at(-1)).toContain("Signed out");
    expect(loadCloudAccount(h.home)).toBeUndefined();
    runWhoami(h.deps);
    expect(h.out.at(-1)).toContain("Not signed in");
  });

  it("login asks for the email and the code on a terminal and stores the account in one go", async () => {
    const h = harness({}, ["dev@example.com", "good-code"]);
    expect(await runAuthLogin({}, h.deps)).toBe(0);
    expect(h.calls.map(c => c.url)).toEqual([`${ORIGIN}/v1/free/signup`, `${ORIGIN}/v1/free/verify`]);
    expect(loadCloudAccount(h.home)?.token).toBe(TOKEN);
  });

  it("without a terminal, login needs --email and verify needs a pending sign-in or --email", async () => {
    const h = harness();
    await expect(runAuthLogin({}, h.deps)).rejects.toThrow(/--email/);
    await expect(runAuthVerify({ code: "good-code" }, h.deps)).rejects.toThrow(/0security login --email/);
    expect(await runAuthVerify({ email: "dev@example.com", code: "good-code" }, h.deps)).toBe(0);
  });

  it("a wrong code fails with the server sentence and stores nothing; bad input and the offline switch refuse before any call", async () => {
    const h = harness();
    expect(await runAuthVerify({ email: "dev@example.com", code: "bad-code" }, h.deps)).toBe(1);
    expect(h.err.join("\n")).toMatch(/HTTP 400.*wrong code/);
    expect(loadCloudAccount(h.home)).toBeUndefined();
    await expect(runAuthLogin({ email: "nope" }, h.deps)).rejects.toBeInstanceOf(UsageError);
    const off = harness({ ZERO_OFFLINE: "1" });
    await expect(runAuthLogin({ email: "dev@example.com" }, off.deps)).rejects.toThrow(/ZERO_OFFLINE/);
    expect(off.calls).toHaveLength(0);
  });

  it("sign-in uses ZERO_CLOUD_URL's origin; the old ZERO_BRAIN_URL still works, with a deprecation note, and loses to the new name", async () => {
    resetHostedNotice();
    const h = harness({ ZERO_CLOUD_URL: "https://cloud.example.test/v1/task", ZERO_BRAIN_URL: "https://old.example.test/v1/task" });
    await runAuthLogin({ email: "dev@example.com" }, h.deps);
    expect(h.calls[0]!.url).toBe("https://cloud.example.test/v1/free/signup");
    expect(h.err).toHaveLength(0);
    resetHostedNotice();
    const old = harness({ ZERO_BRAIN_URL: "https://old.example.test/v1/task" });
    await runAuthLogin({ email: "dev@example.com" }, old.deps);
    expect(old.calls[0]!.url).toBe("https://old.example.test/v1/free/signup");
    expect(old.err.join("\n")).toContain("ZERO_BRAIN_URL is now ZERO_CLOUD_URL");
  });

  it("moves an old ~/.0/brain-account.json to cloud-account.json on first read", () => {
    const h = harness();
    mkdirSync(join(h.home, ".0"), { recursive: true });
    writeFileSync(join(h.home, ".0", "brain-account.json"), JSON.stringify({ email: "old@example.com", token: TOKEN, monthlyLimit: 50, savedAt: "x" }), { mode: 0o600 });
    expect(loadCloudAccount(h.home)).toMatchObject({ email: "old@example.com", token: TOKEN, monthlyLimit: 50 });
    expect(existsSync(join(h.home, ".0", "brain-account.json"))).toBe(false);
    if (process.platform !== "win32") expect(statSync(cloudAccountPath(h.home)).mode & 0o777).toBe(0o600);
    runWhoami(h.deps);
    expect(h.out.at(-1)).toContain("old@example.com");
  });

  it("registers `login verify <code>` and keeps `redteam auth` as a hidden alias that names the new command", async () => {
    const h = harness();
    const program = new Command().exitOverride();
    registerLoginCommand(program, h.deps);
    const redteam = program.command("redteam");
    registerRedteamAuthAlias(redteam, h.deps);
    expect(redteam.commands.find(c => c.name() === "auth")).toBeDefined();
    expect(redteam.helpInformation()).not.toContain("auth");
    await program.parseAsync(["node", "0", "login", "--email", "dev@example.com"]);
    await program.parseAsync(["node", "0", "login", "verify", "good-code"]);
    expect(loadCloudAccount(h.home)?.token).toBe(TOKEN);
    await program.parseAsync(["node", "0", "redteam", "auth", "status"]);
    expect(h.err.join("\n")).toContain("use `0security whoami`");
    expect(h.out.at(-1)).toContain("Signed in to 0security Cloud");
    process.exitCode = 0;
  });
});

describe("hosted generation plan", () => {
  const signedIn = async () => { const h = harness(); await runAuthVerify({ email: "dev@example.com", code: "good-code" }, h.deps); return h; };

  it("uses the account token only without ZERO_CLOUD_TOKEN, and records the usage the service reports for it", async () => {
    const h = await signedIn();
    const plan = planHosted(h.deps.env, {});
    expect(plan.decision).toEqual({ use: true, url: DEFAULT_CLOUD_URL, byDefault: true });
    expect(plan.env["ZERO_CLOUD_TOKEN"]).toBe(TOKEN);
    expect(plan.env["ZERO_CLOUD_URL"]).toBe(DEFAULT_CLOUD_URL);
    const remote = { source: "remote", scenarios: [], note: "", usage: { used: 7, limit: 100 } } as unknown as BrainResult;
    expect(afterHostedCall(remote, plan, new Date("2026-12-10T01:00:00Z"))).toBeUndefined();
    expect(loadCloudAccount(h.home)?.usage).toEqual({ used: 7, limit: 100, seenAt: "2026-12-10T01:00:00.000Z" });
    runWhoami(h.deps);
    expect(h.out.at(-1)).toContain("Last reported usage: 7 of 100");

    const own = planHosted({ ...h.deps.env, ZERO_CLOUD_TOKEN: "explicit-token-0123456789" }, {});
    expect(own.env["ZERO_CLOUD_TOKEN"]).toBe("explicit-token-0123456789");
    afterHostedCall({ ...remote, usage: { used: 1, limit: 5 } } as BrainResult, own);
    expect(loadCloudAccount(h.home)?.usage?.used).toBe(7);

    // The old token name still wins over the account; the new name wins over the old one.
    expect(planHosted({ ...h.deps.env, ZERO_BRAIN_TOKEN: "legacy-token-0123456789" }, {}).env["ZERO_CLOUD_TOKEN"]).toBe("legacy-token-0123456789");
    expect(planHosted({ ...h.deps.env, ZERO_BRAIN_TOKEN: "legacy-token-0123456789", ZERO_CLOUD_TOKEN: "explicit-token-0123456789" }, {}).env["ZERO_CLOUD_TOKEN"]).toBe("explicit-token-0123456789");
  });

  it("signing in turns hosted generation on even with a model of your own; ZERO_OFFLINE still wins and sends no token", async () => {
    const h = await signedIn();
    expect(planHosted(h.deps.env, { localModel: true }).decision.use).toBe(true);
    const off = planHosted({ ...h.deps.env, ZERO_OFFLINE: "1" }, {});
    expect(off.decision).toEqual({ use: false, reason: "offline" });
    expect(off.env["ZERO_CLOUD_TOKEN"]).toBeUndefined();
  });

  it("returns the one warning line on 401, 402, 429 and a web page on the API path", async () => {
    const plan = planHosted({ HOME: harness().home }, {});
    const fallback = (reason: string) => ({ source: "open-catalog", scenarios: [], note: "", fallbackReason: reason }) as unknown as BrainResult;
    expect(afterHostedCall(fallback("no-token"), plan)).toMatch(/needs a free account.*0security login/);
    expect(afterHostedCall(fallback("http-401"), plan)).toMatch(/needs a free account/);
    expect(afterHostedCall(fallback("http-402"), plan)).toMatch(/free monthly limit/);
    expect(afterHostedCall(fallback("http-429"), plan)).toMatch(/free monthly limit/);
    const page = { source: "open-catalog", scenarios: [], note: "", fallbackReason: "http-406", fallbackDetail: "html" } as unknown as BrainResult;
    expect(afterHostedCall(page, plan)).toMatch(/^hosted generation was unavailable \(cloud\.0\.security answered HTTP 406 with a web page, not the generation service\), so the built-in scenarios ran instead\./);
  });

  it("prints the default-use notice once per process, and never for an explicit choice", () => {
    resetHostedNotice();
    const lines: string[] = [];
    noticeOnce({ use: true, url: DEFAULT_CLOUD_URL, byDefault: false }, t => lines.push(t));
    expect(lines).toHaveLength(0);
    for (let i = 0; i < 3; i++) noticeOnce({ use: true, url: DEFAULT_CLOUD_URL, byDefault: true }, t => lines.push(t));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("attack scenarios are generated by 0security Cloud");
    expect(lines[0]).toContain("ZERO_OFFLINE=1");
  });

  it("prints the deprecation note once per process, only when an old name is set without the new one", () => {
    resetHostedNotice();
    const lines: string[] = [];
    deprecatedEnvOnce({ ZERO_CLOUD_TOKEN: "a", ZERO_BRAIN_TOKEN: "b" }, t => lines.push(t));
    expect(lines).toHaveLength(0);
    for (let i = 0; i < 3; i++) deprecatedEnvOnce({ ZERO_BRAIN_TOKEN: "b", ZERO_BRAIN_URL: "https://x.example.test/v1/task" }, t => lines.push(t));
    expect(lines).toEqual(["note: ZERO_BRAIN_URL is now ZERO_CLOUD_URL, ZERO_BRAIN_TOKEN is now ZERO_CLOUD_TOKEN; the old names still work for now."]);
    resetHostedNotice();
  });
});
