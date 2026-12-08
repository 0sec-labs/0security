// The paid native Bitbucket integration (bitbucket-native): `sentinels bitbucket review` and `watch` refuse without a license
// and name the feature; `doctor` and the free harness (Pipelines template, Code Insights upload) do not call the gate. No network is used:
// a licensed run stops at the missing token, which proves the gate let it through.
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTestLicense, makeTestLicense } from "../../web/__fixtures__/test-license.js";
import { registerSentinelsBitbucketCommands } from "../sentinels-bitbucket.js";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
let restore: () => void = () => undefined;
let stderr: ReturnType<typeof vi.spyOn>;
const savedToken = process.env["BITBUCKET_TOKEN"];

beforeEach(() => {
  delete process.env["BITBUCKET_TOKEN"];
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  restore(); restore = () => undefined;
  stderr.mockRestore();
  if (savedToken === undefined) delete process.env["BITBUCKET_TOKEN"]; else process.env["BITBUCKET_TOKEN"] = savedToken;
  process.exitCode = undefined;
});

const key = (features: string[], expiresInDays: number) => { restore(); restore = applyTestLicense(features, { expires: iso(Date.now() + expiresInDays * DAY), issuedAt: iso(Date.now() - 400 * DAY) }); };
const noKey = () => { restore(); delete process.env["ZERO_LICENSE"]; delete process.env["ZERO_LICENSE_FILE"]; restore = () => undefined; };

async function run(sub: string[]): Promise<string> {
  const program = new Command().exitOverride();
  registerSentinelsBitbucketCommands(program.command("sentinels"));
  stderr.mockClear();
  await program.parseAsync(["node", "0", "sentinels", "bitbucket", ...sub]);
  return stderr.mock.calls.map((call: unknown[]) => String(call[0])).join("");
}
const review = ["review", "--platform", "cloud", "--repo", "ws/app", "--checkout", ".", "--pr", "1"];
const watch = ["watch", "--platform", "cloud", "--repo", "ws/app", "--checkout", ".", "--once"];

describe("sentinels bitbucket review and watch need the bitbucket-native license", () => {
  it.each([["review", review], ["watch", watch]])("%s without a key refuses, names the feature and the enterprise page, and exits 2", async (_name, args) => {
    noKey();
    const out = await run(args);
    expect(out).toMatch(/native Bitbucket integration needs an enterprise license/);
    expect(out).toContain("bitbucket-native");
    expect(out).toContain("https://0.security/enterprise/");
    expect(out).toMatch(/Bitbucket Pipelines template.*stay free/);
    expect(process.exitCode).toBe(2);
  });

  it("a key without the name, a forged key and an expired key past grace refuse", async () => {
    key(["rbac"], 30);
    expect(await run(review)).toContain("does not include");
    restore(); restore = () => undefined;
    process.env["ZERO_LICENSE"] = makeTestLicense(["bitbucket-native"]).token.replace(/.$/, c => (c === "A" ? "B" : "A"));
    expect(await run(review)).toContain("not valid");
    key(["bitbucket-native"], -40);
    expect(await run(review)).toMatch(/expired on \d{4}-\d{2}-\d{2}/);
  });

  it("a valid key and a key in its grace get past the gate (they stop at the missing token)", async () => {
    for (const days of [30, -5]) {
      key(["bitbucket-native"], days);
      const out = await run(review);
      expect(out).toContain("Set BITBUCKET_TOKEN");
      expect(out).not.toContain("enterprise license");
    }
  });

  it("doctor is not gated", async () => {
    noKey();
    const out = await run(["doctor", "--platform", "cloud", "--repo", "ws/app", "--json"]);
    expect(out).not.toContain("bitbucket-native");
  });
});
