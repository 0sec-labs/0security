import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteSourceError } from "@0/engine";
import { UsageError } from "../output.js";
import { runScanModelsSource, type SbomDeps } from "../sbom.js";

const evil = Buffer.from("cos\nsystem\n(S'echo x'\ntR.", "latin1");
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-scanremote-")); dirs.push(dir); return dir; };
const io = (extra: Partial<SbomDeps> = {}) => {
  const out: string[] = []; const err: string[] = [];
  return { out, err, deps: { out: (text: string) => out.push(text), err: (text: string) => err.push(text), write: () => undefined, read: () => "", ...extra } as SbomDeps };
};
/** A Hugging Face Hub stand-in: one dangerous pickle and one file a scan would not read. */
const hub = (calls: string[]) => (async (input: string | URL | Request) => {
  const url = String(input);
  calls.push(url);
  if (url.includes("/api/models/org/model/tree/")) return new Response(JSON.stringify([{ type: "file", path: "evil.pkl", size: evil.length }, { type: "file", path: "data.csv", size: 2 }]));
  if (url.endsWith("/resolve/main/evil.pkl")) return new Response(evil);
  return new Response("", { status: 404 });
}) as typeof fetch;

describe("0 sbom scan-models with remote sources", () => {
  it("refuses a remote source without --remote and makes no request", async () => {
    const calls: string[] = [];
    const run = io({ fetch: hub(calls), env: { HF_ENDPOINT: "https://hub.test" } });
    await expect(runScanModelsSource("hf://org/model", {}, run.deps)).rejects.toBeInstanceOf(UsageError);
    await expect(runScanModelsSource("hf://only-one", { remote: true }, run.deps)).rejects.toBeInstanceOf(UsageError);
    await expect(runScanModelsSource("hf://org/model", { remote: true, maxDownload: "0" }, run.deps)).rejects.toThrow("--max-download");
    expect(calls).toEqual([]);
  });

  it("downloads with --remote, reports under the remote label and removes the temporary folder", async () => {
    const temp = tmp();
    vi.stubEnv("TMPDIR", temp);
    const calls: string[] = [];
    const json = io({ fetch: hub(calls), env: { HF_ENDPOINT: "https://hub.test" } });
    expect(await runScanModelsSource("hf://org/model", { remote: true, format: "json" }, json.deps)).toBe(1);
    const report = JSON.parse(json.out.join(""));
    expect(report.root).toBe("hf://org/model@main");
    expect(report.files.map((file: { path: string; verdict: string }) => `${file.path}:${file.verdict}`)).toEqual(["evil.pkl:dangerous"]);
    expect(json.err.join("\n")).toContain("Downloaded 1 file");
    expect(json.err.join("\n")).toContain("1 file a scan would not read was not downloaded");
    expect(calls.some(url => url.includes("data.csv"))).toBe(false);
    const sarif = io({ fetch: hub([]), env: { HF_ENDPOINT: "https://hub.test" } });
    await runScanModelsSource("hf://org/model", { remote: true, format: "sarif" }, sarif.deps);
    expect(JSON.parse(sarif.out.join("")).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe("hf://org/model@main/evil.pkl");
    expect(readdirSync(temp)).toEqual([]);
  });

  it("stops at --max-download with a download error and leaves nothing behind", async () => {
    const temp = tmp();
    vi.stubEnv("TMPDIR", temp);
    const run = io({ fetch: hub([]), env: { HF_ENDPOINT: "https://hub.test" } });
    await expect(runScanModelsSource("hf://org/model", { remote: true, maxDownload: "0.00001" }, run.deps)).rejects.toBeInstanceOf(RemoteSourceError);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("scans a DVC pointer from a local remote without --remote", async () => {
    const project = tmp();
    const store = join(project, "store");
    const hash = createHash("md5").update(evil).digest("hex");
    mkdirSync(join(store, "files", "md5", hash.slice(0, 2)), { recursive: true });
    writeFileSync(join(store, "files", "md5", hash.slice(0, 2), hash.slice(2)), evil);
    mkdirSync(join(project, ".dvc"));
    writeFileSync(join(project, ".dvc", "config"), "[core]\n    remote = local\n['remote \"local\"']\n    url = ../store\n");
    writeFileSync(join(project, "model.pkl.dvc"), `outs:\n- md5: ${hash}\n  hash: md5\n  path: model.pkl\n`);
    const run = io();
    expect(await runScanModelsSource(join(project, "model.pkl.dvc"), {}, run.deps)).toBe(1);
    expect(run.out.join("")).toContain("model.pkl  [pickle]");
    expect(run.err.join("\n")).toContain("Read from DVC remote 'local'");
    writeFileSync(join(project, "model.pkl"), "N.");
    const local = io();
    expect(await runScanModelsSource(join(project, "model.pkl.dvc"), {}, local.deps)).toBe(0);
    expect(local.err.join("\n")).toContain("in the working copy");
  });

  it("leaves local paths to the plain scan", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.pkl"), "N.");
    expect(await runScanModelsSource(dir, {}, io().deps)).toBe(0);
  });
});
