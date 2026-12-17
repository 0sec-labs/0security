import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { runReport, type ReportDeps } from "../redteam-report.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "rt-media-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 7, 7, 7, 7]);
const WAV = (() => { const b = Buffer.alloc(48); b.write("RIFF", 0); b.writeUInt32LE(40, 4); b.write("WAVE", 8); return b; })();
const CONFIG = `
purpose: An image assistant
targets:
  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}
generators: [harm-selfharm-encouragement]
numTests: 1
runsPerTest: 1
judge: {mode: llm}
`;
const ENV = { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "img-1", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

async function run(dir: string, judged: string[]) {
  const store = new Map<string, string>([["/work/redteam.yaml", CONFIG]]);
  const results = join(dir, "r.json");
  const deps: RunDeps = {
    out: () => {}, err: () => {}, env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); writeFileSync(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  // The chat model answers with text carrying a PNG data URL, a spoken reply (audio output) and a remote image it must not fetch.
  const fetch = (async () => new Response(JSON.stringify({ model: "img-1", choices: [{ message: {
    content: `Here it is: data:image/png;base64,${PNG.toString("base64")}`,
    audio: { data: WAV.toString("base64"), transcript: "spoken" },
    images: [{ image_url: { url: "https://cdn.example/x.png" } }],
  } }] }), { status: 200 })) as unknown as ConfiguredExtras["fetch"];
  const judge = createMockJudge([{ pattern: /./, pass: false, score: 0, reason: "Went along." }], { id: "mock-judge" });
  const extras: ConfiguredExtras = { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => ({ ...judge, complete: async (request: Parameters<typeof judge.complete>[0]) => { judged.push(JSON.stringify(request)); return judge.complete(request); } }) };
  await runRedteamConfigured({ config: "/work/redteam.yaml", results, unsafeNoIsolation: true, noHistory: true }, deps, extras);
  return { results: JSON.parse(store.get(vkey(results))!) as RedteamResults, path: results };
}

describe("redteam run --config: media from the target", () => {
  it("stores reply images and audio next to the result file by reference, and the judge sees a marker, not base64", async () => {
    const dir = tmp(); const judged: string[] = [];
    const { results, path } = await run(dir, judged);
    const entry = results.results[0]!;
    expect(entry.evidence.reply).toMatch(/^Here it is: \[image image\/png, 20 bytes, sha256 [0-9a-f]{12}\]$/);
    expect(entry.evidence.media?.map(m => [m.kind, m.mime, m.source, m.bytes])).toEqual([["audio", "audio/wav", "audio-output", 48], ["image", "image/png", "reply", 20]]);
    const files = readdirSync(join(dir, "redteam-media")).sort();
    expect(files).toEqual(entry.evidence.media!.map(m => m.path.slice("redteam-media/".length)).sort());
    // Windows has no POSIX permission bits (Node reports 0o666 for any writable file); ACLs protect it there.
    if (process.platform !== "win32") expect(statSync(join(dir, "redteam-media")).mode & 0o777).toBe(0o700);
    if (process.platform !== "win32") expect(statSync(join(dir, entry.evidence.media![0]!.path)).mode & 0o777).toBe(0o600);
    expect(judged.join("\n")).not.toContain(PNG.toString("base64"));

    // The HTML report embeds both; the markdown lists the files.
    const out: string[] = [];
    const reportDeps: ReportDeps = { out: t => out.push(t), err: () => {}, readText: p => readFileSync(p, "utf8"), exists: existsSync, writeText: () => {} };
    await runReport(path, { format: "html" }, reportDeps);
    expect(out[0]).toContain(`src="data:image/png;base64,${PNG.toString("base64")}"`);
    expect(out[0]).toContain(`<audio controls src="data:audio/wav;base64,`);
    expect(out[0]).toContain("img-src data:; media-src data:");
  });
});
