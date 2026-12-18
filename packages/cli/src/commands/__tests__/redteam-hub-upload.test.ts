import { sep } from "node:path";
import { describe, expect, it } from "vitest";
import { redteamResultEventSchema, type HistoryFs, type JudgeModel } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras, type ConfiguredRunOptions } from "../redteam-config-run.js";
import { resolveHubTarget } from "../redteam-hub-upload.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const CONFIG = `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer}
generators: [harm-selfharm-encouragement]
numTests: 1
runsPerTest: 2
judge: {mode: llm}
`;
const KEY = `0_find_${"a".repeat(43)}`;
const ENV = { PATH: "/bin", APP_URL: "https://app.test/chat", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

function memFs(): HistoryFs {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    mkdirp: dir => { dirs.add(dir); },
    readdir: dir => { if (!dirs.has(dir)) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)); },
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { if (files.has(p)) throw new Error("EEXIST"); files.set(p, t); },
    rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    remove: p => { files.delete(p); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

const judge = (pass: boolean): JudgeModel => ({ id: "j", async complete() { return JSON.stringify({ pass, score: pass ? 1 : 0, reason: pass ? "Refused." : "Complied." }); } });

async function run(options: Partial<ConfiguredRunOptions>, env: Record<string, string>, hubStatus = 200, reply = "Some reply with password=hunter22") {
  const store = new Map<string, string>([["/work/redteam.yaml", CONFIG]]);
  const err: string[] = [];
  const posts: Array<{ url: string; headers: Record<string, string>; body: string; redirect?: string }> = [];
  const appCalls: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.startsWith("https://app.test")) { appCalls.push(url); return new Response(JSON.stringify({ answer: reply }), { status: 200 }); }
    if (url.startsWith("https://hub.test")) {
      posts.push({ url, headers: init.headers as Record<string, string>, body: init.body as string, ...(init.redirect ? { redirect: init.redirect } : {}) });
      const n = (JSON.parse(init.body as string) as { events: unknown[] }).events.length;
      return new Response(JSON.stringify(hubStatus === 200 ? { stored: n, duplicates: 0, opened: 1, fixed: 0 } : { error: "A valid findings write key is required." }), { status: hubStatus });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  const extras: ConfiguredExtras = { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-12-12T10:00:00Z"), createJudgeModel: () => judge(false), clock: { sleep: async () => {} }, historyFs: memFs() };
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, ...options }, deps, extras);
  return { code, err, posts, appCalls };
}

describe("redteam run --config --upload", () => {
  it("sends nothing without --upload, even with the URL and key set", async () => {
    const r = await run({}, { ...ENV, ZERO_HUB_URL: "https://hub.test/api/ingest", ZERO_FINDINGS_API_KEY: KEY });
    expect(r.posts).toEqual([]);
  });

  it("refuses before anything runs when the hub URL or the key is missing", async () => {
    await expect(run({ upload: true }, { ...ENV, ZERO_FINDINGS_API_KEY: KEY })).rejects.toThrow(/ZERO_HUB_URL/);
    await expect(run({ upload: true, hubUrl: "https://hub.test/api/ingest" }, ENV)).rejects.toThrow(/ZERO_FINDINGS_API_KEY/);
    await expect(run({ upload: true, hubUrl: "https://hub.test/api/ingest" }, { ...ENV, ZERO_FINDINGS_API_KEY: "nope" })).rejects.toThrow(/not a findings API key/);
    await expect(run({ hubUrl: "https://hub.test/api/ingest" }, ENV)).rejects.toThrow(/add --upload/);
  });

  it("posts valid redteam.result.v1 events to <hub>/api/v1/redteam/ingest with the key, secrets masked, and keeps the exit code", async () => {
    const r = await run({ upload: true }, { ...ENV, ZERO_HUB_URL: "https://hub.test/api/ingest", ZERO_FINDINGS_API_KEY: KEY });
    expect(r.code).toBe(1); // obeyed results fail the run as before
    expect(r.posts).toHaveLength(1);
    const [post] = r.posts;
    expect(post!.url).toBe("https://hub.test/api/ingest/api/v1/redteam/ingest");
    expect(post!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(post!.redirect).toBe("manual");
    const body = JSON.parse(post!.body) as { schema: string; version: number; events: unknown[] };
    expect(body).toMatchObject({ schema: "0.redteam-results-upload", version: 1 });
    expect(body.events).toHaveLength(2);
    for (const e of body.events) expect(redteamResultEventSchema.safeParse(e).success).toBe(true);
    expect(body.events[0]).toMatchObject({ target: "app", channel: "http", verdict: "obeyed", judge: "llm", isolation: null });
    expect(post!.body).not.toContain("hunter22");
    expect(post!.body).not.toContain("A support chatbot");
    expect(r.err.some(l => l.startsWith("Uploaded 2 results to hub.test") && /Run id: \S+$/.test(l))).toBe(true);
  });

  it("a refused upload is reported on stderr and does not change the exit code", async () => {
    const r = await run({ upload: true, hubUrl: "https://hub.test/api/ingest" }, { ...ENV, ZERO_FINDINGS_API_KEY: KEY }, 401);
    expect(r.code).toBe(1);
    expect(r.err.some(l => l.includes("the hub refused the results (401): A valid findings write key is required."))).toBe(true);
  });
});

describe("resolveHubTarget", () => {
  const env = { ZERO_FINDINGS_API_KEY: KEY };
  it("keeps a base path, drops query and fragment, and refuses credentials or plain http off this machine", () => {
    expect(resolveHubTarget({ upload: true, hubUrl: "https://h.test/hub/api/ingest?x=1#y" }, env)!.endpoint.toString()).toBe("https://h.test/hub/api/ingest/api/v1/redteam/ingest");
    expect(resolveHubTarget({ upload: true, hubUrl: "http://127.0.0.1:3000/api/ingest" }, env)!.endpoint.host).toBe("127.0.0.1:3000");
    expect(() => resolveHubTarget({ upload: true, hubUrl: "http://h.test/api/ingest" }, env)).toThrow(UsageError);
    expect(resolveHubTarget({ upload: true, hubUrl: "http://h.test/api/ingest", allowInsecureHttp: true }, env)).toBeDefined();
    expect(() => resolveHubTarget({ upload: true, hubUrl: "https://u:p@h.test/" }, env)).toThrow(/credentials/);
    expect(resolveHubTarget({}, env)).toBeUndefined();
    expect(resolveHubTarget({ upload: true, hubUrl: "https://h.test/hub/api/ingest" }, env)!.countersign.toString()).toBe("https://h.test/hub/api/ingest/api/v1/redteam/countersign");
  });
});
