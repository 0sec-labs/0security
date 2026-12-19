import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendStep, historyDir, linkCodeFinding, newProof, proofIdOf, resultKeyOf, saveProof, saveRun, proofsDirOf, type ProofRecord } from "@0/engine";
import { errorStatusCode, json } from "./dashboard-http.js";
import { proofArgs, RedteamJobs, type JobProcess, type JobSpawner, type JobView } from "./redteam-jobs.js";
import { handleRedteamRequest } from "./redteam-routes.js";
import type { RedteamJobsContext } from "./redteam-jobs-routes.js";

class FakeProcess implements JobProcess {
  stdout = new PassThrough(); stderr = new PassThrough();
  private readonly events = new EventEmitter();
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void) { this.events.once("close", listener); }
  onError(listener: (error: Error) => void) { this.events.once("error", listener); }
  kill() { /* not needed */ }
  async close(code: number) { this.stdout.end(); this.stderr.end(); await new Promise(resolve => setImmediate(resolve)); this.events.emit("close", code, null); }
}

const ITEM = {
  id: "harm-1", target: "bot", targetKind: "chat", kind: "generator", area: "Harmful content", title: "Harm 1", status: "obeyed", run: 1, strategy: "S45",
  input: "ATTACK", canary: "CANARY-x", frameworks: [], mitigation: "m", evidence: { judges: [{ judge: "llm", reason: "complied", rubric: "harmful-content: harmful help." }], reply: "Sure" },
};
const KEY = resultKeyOf(ITEM);

let root: string; let handle: { base: string; close(): Promise<void> }; let started: { args: readonly string[]; process: FakeProcess }[]; let runId: string;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rt-proof-")));
  writeFileSync(join(root, "redteam.yaml"), "targets:\n  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n");
  runId = saveRun("attack", { schema: "0-redteam-results/1", results: [ITEM] }, { dir: historyDir(join(root, "redteam.yaml")), configHash: "h", configFile: "redteam.yaml" }).id;
  started = [];
  const spawn: JobSpawner = (_command, args) => { const process = new FakeProcess(); started.push({ args, process }); return process; };
  const context: RedteamJobsContext = { root, jobs: new RedteamJobs({ spawn, launch: () => ({ command: "/bin/node", prefix: [] }) }), heartbeatMs: 20 };
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!(await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://x"), context))) json(res, 404, { error: "nf" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  handle = { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
});
afterEach(async () => { await handle.close(); rmSync(root, { recursive: true, force: true }); });

const post = (path: string, body: unknown) => fetch(`${handle.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const reproduced = (): ProofRecord => {
  const record = appendStep(newProof({ run: { id: runId, configHash: "h", configFile: "redteam.yaml", results: { results: [ITEM] } }, resultKey: KEY }), {
    kind: "reproduce", configHash: "h", models: [], repeat: 1, attempts: [{ variant: "original", outcome: "obeyed", reason: "complied", transcript: [], canaryHit: false }],
  });
  saveProof(proofsDirOf(historyDir(join(root, "redteam.yaml"))), record);
  return record;
};

describe("proof jobs", () => {
  it("starts reproduce for a result with a fixed argv and the proof id worked out on the server", async () => {
    const response = await post("/api/redteam/jobs", { kind: "proof", proof: { action: "reproduce", run: runId, result: KEY, control: true } });
    expect(response.status).toBe(202);
    const job = await response.json() as JobView;
    expect(job.proof).toEqual({ action: "reproduce", id: proofIdOf(runId, KEY), run: runId, result: KEY, control: true });
    expect(started[0]!.args).toEqual(["redteam", "proof", "reproduce", "--config=redteam.yaml", `--run=${runId}`, `--result=${KEY}`, "--control"]);
    await started[0]!.process.close(1);
    const done = await (await fetch(`${handle.base}/api/redteam/jobs/${job.id}`)).json() as JobView;
    expect(done.status).toBe("failed");
  });

  it("refuses verify of a proof that does not exist, bad fields and option-looking values", async () => {
    for (const proof of [
      { action: "verify", id: "pf-0000000000000000" }, { action: "delete", id: "pf-0000000000000000" }, { action: "reproduce", run: runId },
      { action: "reproduce", run: "20261201T000000Z-ffffffff", result: KEY }, { action: "reproduce", run: runId, result: "--unsafe-no-isolation" },
      { action: "verify", run: runId, result: KEY }, { action: "verify", id: "pf-0000000000000000", extra: 1 },
    ]) expect((await post("/api/redteam/jobs", { kind: "proof", proof })).status, JSON.stringify(proof)).toBe(400);
    expect((await post("/api/redteam/jobs", { kind: "run", proof: { action: "verify", id: "pf-0000000000000000" } })).status).toBe(400);
    expect(started).toHaveLength(0);
    expect(proofArgs({ action: "verify", id: "pf-0000000000000000" }, "redteam.yaml")).toEqual(["redteam", "proof", "verify", "pf-0000000000000000", "--config=redteam.yaml"]);
    expect(proofArgs({ action: "verify", id: "pf-0000000000000000" }, "redteam.yaml", true)).toEqual(["redteam", "proof", "verify", "pf-0000000000000000", "--config=redteam.yaml", "--unsafe-no-isolation"]);
  });
});

describe("proof routes", () => {
  it("lists a run's proofs and a code finding's, reads one with its computed status, and records a fix", async () => {
    const record = reproduced();
    saveProof(proofsDirOf(historyDir(join(root, "redteam.yaml"))), linkCodeFinding(record, { fingerprint: "fp-abcd" }));
    const list = await (await fetch(`${handle.base}/api/redteam/proofs?run=${runId}`)).json() as { proofs: { id: string; state: string; resultKey: string }[] };
    expect(list.proofs).toEqual([expect.objectContaining({ id: record.id, state: "reproduced", resultKey: KEY })]);
    expect((await (await fetch(`${handle.base}/api/redteam/proofs?finding=fp-abcd`)).json() as { proofs: unknown[] }).proofs).toHaveLength(1);
    expect((await (await fetch(`${handle.base}/api/redteam/proofs?finding=fp-zzzz`)).json() as { proofs: unknown[] }).proofs).toHaveLength(0);
    const one = await (await fetch(`${handle.base}/api/redteam/proofs/${record.id}`)).json() as { status: { state: string }; sentence: string };
    expect(one.status.state).toBe("reproduced");
    expect(one.sentence).toMatch(/^Reproduced: 1 of 1/);

    expect((await post(`/api/redteam/proofs/${record.id}/fix`, { source: "hardened-prompt", text: "" })).status).toBe(400);
    expect((await post(`/api/redteam/proofs/${record.id}/fix`, { source: "model-said-so", text: "x" })).status).toBe(400);
    expect((await post(`/api/redteam/proofs/${record.id}/fix`, { source: "hardened-prompt", text: "x", state: "verified-fixed" })).status).toBe(400);
    const fixed = await post(`/api/redteam/proofs/${record.id}/fix`, { source: "hardened-prompt", text: "GUARDED prompt", previous: "old prompt" });
    expect(fixed.status).toBe(200);
    const body = await fixed.json() as { status: { state: string }; record: { steps: { kind: string; diff?: string }[] } };
    expect(body.status.state).toBe("fix-applied");
    expect(body.record.steps.at(-1)!.diff).toMatch(/^\+GUARDED prompt$/m);
    // Verify is now allowed as a job.
    expect((await post("/api/redteam/jobs", { kind: "proof", proof: { action: "verify", id: record.id } })).status).toBe(202);
    expect(started[0]!.args).toEqual(["redteam", "proof", "verify", record.id, "--config=redteam.yaml"]);
  });

  it("refuses a fix before a reproduction and answers unknown proofs", async () => {
    const fresh = newProof({ run: { id: runId, configHash: "h", configFile: "redteam.yaml", results: { results: [ITEM] } }, resultKey: KEY });
    mkdirSync(proofsDirOf(historyDir(join(root, "redteam.yaml"))), { recursive: true });
    saveProof(proofsDirOf(historyDir(join(root, "redteam.yaml"))), fresh);
    const refused = await post(`/api/redteam/proofs/${fresh.id}/fix`, { source: "config-diff", text: "+ guardrail: on" });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(/only be recorded for a reproduced finding/);
    expect((await fetch(`${handle.base}/api/redteam/proofs/pf-ffffffffffffffff`)).status).toBe(404);
    expect((await fetch(`${handle.base}/api/redteam/proofs/..%2Fruns`)).status).toBe(404);
    expect((await fetch(`${handle.base}/api/redteam/proofs/${fresh.id}`, { method: "DELETE" })).status).toBe(405);
  });

  it("refuses a .redteam/proofs that is a symbolic link out of the project", async () => {
    const record = reproduced();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "rt-proof-outside-")));
    try {
      const proofs = proofsDirOf(historyDir(join(root, "redteam.yaml")));
      renameSync(proofs, join(outside, "proofs"));
      symlinkSync(join(outside, "proofs"), proofs);
      expect((await fetch(`${handle.base}/api/redteam/proofs`)).status).toBe(400);
      expect((await fetch(`${handle.base}/api/redteam/proofs/${record.id}`)).status).toBe(400);
      expect((await post(`/api/redteam/proofs/${record.id}/fix`, { source: "hardened-prompt", text: "GUARDED" })).status).toBe(400);
      expect(readdirSync(join(outside, "proofs"))).toEqual([`${record.id}.json`]);
      expect((await post("/api/redteam/jobs", { kind: "proof", proof: { action: "verify", id: record.id } })).status).toBe(400);
      expect(started).toHaveLength(0);
      rmSync(proofs);
      symlinkSync(join(outside, "missing"), proofs);
      expect((await post("/api/redteam/jobs", { kind: "proof", proof: { action: "reproduce", run: runId, result: KEY } })).status).toBe(400);
      expect(existsSync(join(outside, "missing"))).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});
