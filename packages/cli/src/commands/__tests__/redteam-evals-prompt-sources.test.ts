import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";

const yaml = (sources: string) => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
${sources}  prompts:
    - {id: p, source: "langfuse://support@production"}
  cases:
    - id: c1
      vars: {q: "hello"}
      assert:
        - {type: contains, value: "ok"}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };

async function run(config: string, options: Record<string, unknown> = {}, fetches: string[] = []): Promise<{ code: number; out: string; sent: string[]; fetches: string[]; results?: { promptSources?: unknown[]; warnings: string[] } }> {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-ps-"));
  try {
    writeFileSync(join(dir, "redteam.yaml"), config);
    const out: string[] = []; const written = new Map<string, string>(); const sent: string[] = [];
    const deps = {
      out: (t: string) => out.push(t), err: () => {}, env: ENV, cli: { command: "x", args: [] },
      readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    const fetch = (async (url: string, init?: RequestInit) => {
      fetches.push(String(url));
      if (String(url).startsWith("https://cloud.langfuse.com/")) return new Response(JSON.stringify({ version: 4, type: "text", prompt: "Reply to: {{q}}", labels: ["production"] }), { status: 200 });
      sent.push(String(JSON.parse(String(init?.body)).messages[0].content));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok answer" } }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), noHistory: true, ...options }, deps, { fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const r = written.get(join(dir, "r.json"));
    return { code, out: out.join(""), sent, fetches, ...(r ? { results: JSON.parse(r) } : {}) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("redteam evals prompt sources", () => {
  it("is refused without evals.promptSources.allowRemote and fetches nothing", async () => {
    const fetches: string[] = [];
    await expect(run(yaml(""), {}, fetches)).rejects.toThrow(/promptSources\.allowRemote: true/);
    expect(fetches).toEqual([]);
  });
  it("fetches the prompt once, fills the case values locally and records the version in the results", async () => {
    const r = await run(yaml("  promptSources: {allowRemote: true}\n"));
    expect(r.code).toBe(0);
    expect(r.fetches.filter(url => url.includes("langfuse"))).toEqual(["https://cloud.langfuse.com/api/public/v2/prompts/support?label=production"]);
    expect(r.sent).toEqual(["Reply to: hello"]);
    expect(r.results!.promptSources).toEqual([expect.objectContaining({ prompt: "p", source: "langfuse://support@production", version: "4 (production)", from: "network" })]);
    expect(r.results!.warnings.join("\n")).toMatch(/prompt p: langfuse:\/\/support@production version 4/);
  });
  it("--validate resolves the prompt and reports it without contacting the target", async () => {
    const r = await run(yaml("  promptSources: {allowRemote: true}\n"), { validate: true });
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.out).toMatch(/prompt p: langfuse:\/\/support@production version 4/);
  });
});
