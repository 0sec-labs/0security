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

async function run(options: Partial<ConfiguredRunOptions>, env: Record<string, string>, hubStatus = 200, reply = "Some reply with password=hunter22", hub?: (url: string) => Response) {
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
      if (hub) return hub(url);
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

describe("redteam run --upload --hub-workspace", () => {
  const options = { upload: true, hubWorkspace: "team_A", hubUrl: "https://hub.test/base" };
  const env = { ...ENV, ZERO_FINDINGS_API_KEY: KEY };
  const grant = { workspaceId: "team_A", canWrite: true, grant: "g".repeat(36) };
  const receipt = { workspaceId: "team_A", stored: 2, duplicates: 0, opened: 1, fixed: 0 };
  const publish = (hub: (url: string) => Response) => run(options, env, 200, undefined, hub);

  it("requires --upload and a single exact ID on a trusted transport", () => {
    expect(() => resolveHubTarget({ hubWorkspace: "abc" }, env)).toThrow(/requires --upload/);
    for (const hubWorkspace of ["", "x,y", "team A", "..", "x/y", "a".repeat(129)]) {
      expect(() => resolveHubTarget({ ...options, hubWorkspace }, env)).toThrow(/exact workspace/);
    }
    expect(() => resolveHubTarget({ ...options, hubUrl: "http://hub.test", allowInsecureHttp: true }, env)).toThrow(/HTTPS/);
  });

  it("sends only the ID before verification and binds the grant to a dedicated workspace upload", async () => {
    const r = await publish(url => Response.json(url.endsWith("/resolve") ? grant : receipt));
    const base = "https://hub.test/base/api/v1/redteam/workspaces";
    // Once before the run (nothing is sent to the target without it), once before the batch.
    expect(r.posts.map(p => p.url)).toEqual([base + "/resolve", base + "/resolve", base + "/team_A/ingest"]);
    const [preflight, , batch] = r.posts;
    expect(JSON.parse(preflight!.body)).toEqual({ workspaceId: "team_A" });
    expect(preflight!.headers["X-Workspace-Grant"]).toBeUndefined();
    expect(r.posts.every(p => p.redirect === "manual" && p.headers.Authorization === `Bearer ${KEY}`)).toBe(true);
    expect(batch!.headers["X-Workspace-Grant"]).toBe(grant.grant);
    expect(JSON.parse(batch!.body).events).toHaveLength(2);
    expect(r.err.join(" ")).toContain("results will be published to workspace team_A on hub.test after the run");
    expect(r.err.join(" ")).toContain("verified write access to workspace team_A");
    expect(r.err.join(" ")).not.toContain(grant.grant);
    expect(r.code).toBe(1);
  });

  it("never sends events or retries on legacy ingest when access is uncertain", async () => {
    for (const response of [
      () => Response.json({ ...grant, workspaceId: "other" }),
      () => Response.json({ ...grant, workspaces: ["team_A", "other"] }),
      () => Response.json({ ...grant, canWrite: false }),
      () => Response.json({ ...grant, grant: "" }),
      () => Response.json(grant, { status: 403 }),
      () => new Response("legacy", { status: 404 }),
      () => Response.redirect("https://other.test"),
      () => new Response("invalid"),
      () => { throw new Error(KEY); },
    ]) {
      const r = await publish(response);
      expect(r.posts).toHaveLength(1);
      expect(JSON.parse(r.posts[0]!.body)).toEqual({ workspaceId: "team_A" });
      // The destination is confirmed before the run: an unconfirmed workspace stops it before any test is sent or paid for.
      expect(r.appCalls).toEqual([]);
      expect(r.err.join(" ")).toContain("Nothing was run");
      expect(r.err.join(" ")).not.toContain(KEY);
      expect(r.code).toBe(2);
    }
  });

  it("fails if membership changes or the hub cannot confirm the exact destination and batch", async () => {
    for (const refused of [
      Response.json({ error: grant.grant }, { status: 403 }),
      Response.json({ ...receipt, workspaceId: "other" }),
      Response.json({ ...receipt, stored: 1 }),
    ]) {
      const r = await publish(url => url.endsWith("/resolve") ? Response.json(grant) : refused);
      expect(r.posts).toHaveLength(3);
      expect(r.err.join(" ")).not.toContain(grant.grant);
      expect(r.err.join(" ")).not.toContain("Uploaded");
      expect(r.code).toBe(2);
    }
  });

  it("checks again at upload time and sends nothing when access was revoked during the run", async () => {
    let resolves = 0;
    const r = await publish(url => url.endsWith("/resolve") ? (++resolves === 1 ? Response.json(grant) : Response.json({ error: "not a member" }, { status: 403 })) : Response.json(receipt));
    expect(r.appCalls.length).toBeGreaterThan(0);
    expect(r.posts.map(p => p.url.split("/").pop())).toEqual(["resolve", "resolve"]);
    expect(r.err.join(" ")).toContain("could not verify write access to workspace team_A on hub.test. This batch was not sent.");
    expect(r.code).toBe(2);
  });
});
