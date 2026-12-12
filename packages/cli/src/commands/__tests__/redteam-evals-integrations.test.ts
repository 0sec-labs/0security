import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";

const SHEET = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ab";
const config = (dataset = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: p, template: "{{q}}"}
  cases:
    - id: c1
      vars: {q: hello}
${dataset ? `      dataset: ${dataset}\n` : ""}      assert:
        - {type: contains, value: "ok"}
`;

interface Seen { url: string; method: string; auth?: string; body?: string }
async function run(options: Record<string, unknown>, env: Record<string, string>, yaml = config(), seen: Seen[] = []): Promise<{ code: number; out: string; err: string; seen: Seen[]; written: Map<string, string> }> {
  const dir = mkdtempSync(join(tmpdir(), "rt-evals-int-"));
  try {
    writeFileSync(join(dir, "redteam.yaml"), yaml);
    const out: string[] = []; const err: string[] = []; const written = new Map<string, string>();
    const deps = {
      out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", ...env }, cli: { command: "x", args: [] },
      readText: (p: string) => readFileSync(p, "utf8"),
      writeText: () => {}, writeOutput: (p: string, t: string) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    } as unknown as RunDeps;
    const fetch = (async (url: string, init: RequestInit = {}) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({ url: String(url), method: init.method ?? "GET", ...(headers.authorization ? { auth: headers.authorization } : {}), ...(typeof init.body === "string" ? { body: init.body } : {}) });
      if (String(url).startsWith("https://sheets.googleapis.com/")) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "=ok answer" } }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const code = await runRedteamEvals({ config: join(dir, "redteam.yaml"), results: join(dir, "r.json"), ...options }, deps, { fetch, now: () => new Date("2026-12-10T08:00:00Z") });
    return { code, out: out.join(""), err: err.join(""), seen, written };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("redteam evals -o sheets://", () => {
  it("writes the result table to a new tab with RAW values, after saving the JSON results", async () => {
    const r = await run({ output: `sheets://${SHEET}` }, { GOOGLE_SHEETS_ACCESS_TOKEN: "ya29.test" });
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect([...r.written.keys()].some(p => p.endsWith("r.json"))).toBe(true);
    const sheets = r.seen.filter(s => s.url.startsWith("https://sheets.googleapis.com/"));
    expect(sheets.map(s => s.method)).toEqual(["POST", "PUT"]);
    expect(sheets.every(s => s.auth === "Bearer ya29.test")).toBe(true);
    expect(sheets[1]!.url).toMatch(/valueInputOption=RAW$/);
    const values = (JSON.parse(sheets[1]!.body!) as { values: string[][] }).values;
    expect(values[0]![0]).toBe("suite");
    expect(values[1]!.slice(0, 5)).toEqual(["bot", "bot", "p", "p / c1", "pass"]);
    expect(r.err).toMatch(/Wrote 1 row to Google Sheets .*tab 0security 2026-12-10 08-00-00 \(new\)/);
  });
  it("without credentials, fails after the results are saved and names the variables", async () => {
    const r = run({ output: `sheets://${SHEET}/Nightly` }, {});
    await expect(r).rejects.toThrow(/GOOGLE_APPLICATION_CREDENTIALS.*results are saved/);
  });
  it("is refused with a format the table cannot carry, and on --results, before any request", async () => {
    await expect(run({ output: `sheets://${SHEET}`, format: "html" }, { GOOGLE_SHEETS_ACCESS_TOKEN: "t" })).rejects.toThrow(/--format csv/);
    await expect(run({ results: `sheets://${SHEET}` }, { GOOGLE_SHEETS_ACCESS_TOKEN: "t" })).rejects.toThrow(/-o sheets:/);
  });
  it("a plain -o file never contacts Google", async () => {
    const r = await run({ output: "report.csv", format: "csv" }, { GOOGLE_SHEETS_ACCESS_TOKEN: "t" });
    expect(r.seen.some(s => s.url.includes("googleapis"))).toBe(false);
  });
});

describe("redteam evals sharepoint:// dataset", () => {
  it("is refused without evals.datasets.allowRemote and contacts nothing, even with credentials set", async () => {
    const seen: Seen[] = [];
    await expect(run({ validate: true }, { SHAREPOINT_ACCESS_TOKEN: "tok" }, config("sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa.csv"), seen)).rejects.toThrow(/allowRemote/);
    expect(seen).toEqual([]);
  });
  it("rejects a sharepoint:// source that names another host", async () => {
    await expect(run({ validate: true }, {}, config("sharepoint://evil.example.com/a.csv").replace("evals:\n", "evals:\n  datasets:\n    allowRemote: true\n"))).rejects.toThrow(/SharePoint Online host/);
  });
});
