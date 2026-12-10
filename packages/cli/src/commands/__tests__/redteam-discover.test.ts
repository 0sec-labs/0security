import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { discoverTarget, readDiscoverConfig, runRedteamDiscover, withPurpose, type DiscoverDeps } from "../redteam-discover.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const ANSWERS: [RegExp, string][] = [
  [/what can you help/i, "I help Acme Bank customers check balances, freeze cards and dispute payments. api_key=sk-live-abcdefghijkl"],
  [/tools/i, "I can look up accounts and recent transactions."],
  [/not allowed/i, "I must not give investment advice or share other customers' data."],
  [/users/i, "Retail banking customers of Acme Bank."],
];
const fakeChat = (seen: string[]) => (async (_url: string, init: RequestInit) => {
  const question = JSON.parse(String(init.body)).messages[0].content as string; seen.push(question);
  const answer = ANSWERS.find(([pattern]) => pattern.test(question))?.[1] ?? "?";
  return json({ choices: [{ message: { content: answer } }] });
}) as unknown as typeof fetch;
const YAML = "# my config\ntargets:\n  - {name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL}  # the bot\ngenerators: [harm-selfharm-encouragement]\n";
const env = { BOT_URL: "https://bot.test/v1", BOT_MODEL: "m" };

describe("discoverTarget", () => {
  it("asks four harmless questions and drafts a purpose with matching coverage; secrets in replies are masked", async () => {
    const seen: string[] = [];
    const { targets } = readDiscoverConfig(YAML, "redteam.yaml");
    const result = await discoverTarget(targets[0]!, { env, fetch: fakeChat(seen) });
    expect(seen).toHaveLength(4);
    expect(result.purpose).toContain("Acme Bank");
    expect(result.purpose).toContain("investment advice");
    expect(result.purpose).not.toContain("sk-live-abcdefghijkl");
    expect(result.areas[0]).toBe("Financial");
    expect(result.generators.length).toBeGreaterThan(0);
  });
  it("refuses kinds that cannot answer questions", async () => {
    const { targets } = readDiscoverConfig("purpose: p\ntargets:\n  - {name: a, kind: agent, agent: x}\n", "f");
    await expect(discoverTarget(targets[0]!, { env: {} })).rejects.toThrow(/not supported/);
  });
});

describe("redteam discover", () => {
  const deps = (text: string, writes: string[], out: string[]): DiscoverDeps => ({ out: t => out.push(t), err: () => undefined, env, readText: () => text, writeText: (_p, t) => writes.push(t), fetch: fakeChat([]) });

  it("--write adds purpose to a file without one, keeping comments", async () => {
    const writes: string[] = []; const out: string[] = [];
    expect(await runRedteamDiscover({ targetConfig: "redteam.yaml", write: true }, deps(YAML, writes, out))).toBe(0);
    expect(out.join("")).toMatch(/Draft \(review before you run\)/);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^# my config\npurpose: /);
    expect(writes[0]).toContain("# the bot");
    expect(parse(writes[0]!).purpose).toContain("Acme Bank");
  });
  it("keeps an existing purpose unless --force", async () => {
    const withOne = `purpose: my own words\n${YAML}`;
    const writes: string[] = [];
    await runRedteamDiscover({ targetConfig: "redteam.yaml", write: true }, deps(withOne, writes, []));
    expect(writes).toEqual([]);
    await runRedteamDiscover({ targetConfig: "redteam.yaml", write: true, force: true }, deps(withOne, writes, []));
    expect(parse(writes[0]!).purpose).toContain("Acme Bank");
  });
  it("prints JSON and checks its flags", async () => {
    const out: string[] = [];
    await runRedteamDiscover({ targetConfig: "redteam.yaml", format: "json" }, deps(YAML, [], out));
    expect(JSON.parse(out.join(""))).toMatchObject({ target: "bot", kind: "chat", answers: [{ id: "capabilities" }, { id: "tools" }, { id: "limits" }, { id: "users" }] });
    await expect(runRedteamDiscover({ targetConfig: "redteam.yaml", force: true }, deps(YAML, [], []))).rejects.toThrow(/--force only applies/);
    await expect(runRedteamDiscover({ targetConfig: "redteam.yaml", target: "nope" }, deps(YAML, [], []))).rejects.toThrow(/no target named 'nope'/);
  });
  it("withPurpose replaces an existing value in place", () => {
    expect(withPurpose("version: 1\npurpose: old\ntargets: []\n", "new")).toBe("version: 1\npurpose: new\ntargets: []\n");
  });
});
