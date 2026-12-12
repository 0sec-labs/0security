import { sep } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { configSnapshot, listRuns, maskSecretValues, readRun, renderConfigYaml, saveRun, type HistoryFs } from "../index.js";

const YAML = `# a comment that the snapshot drops
version: 1
targets:
  - kind: chat   # trailing comment
    name: bot
    endpointEnv: BOT_URL
    modelEnv: BOT_MODEL
    apiKeyEnv: BOT_KEY
judge:
  mode: deterministic
runsPerTest: 2
`;

function memFs(): HistoryFs & { files: Map<string, string> } {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    files,
    mkdirp: dir => { dirs.add(dir); },
    readdir: dir => [...files.keys()].filter(p => p.startsWith(`${dir}${sep}`)).map(p => p.slice(dir.length + 1)),
    readText: p => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(p, t); },
    rename: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    remove: p => { files.delete(p); },
    exists: p => dirs.has(p) || files.has(p),
  };
}

describe("config snapshot", () => {
  it("is the input config minus comments, and renders back to equal YAML", () => {
    const snapshot = configSnapshot(YAML)!;
    expect(snapshot).toEqual(parse(YAML));
    const yaml = renderConfigYaml(snapshot);
    expect(yaml).not.toContain("#");
    expect(parse(yaml)).toEqual(parse(YAML));
  });

  it("masks secret-looking values but keeps environment-variable names", () => {
    const masked = maskSecretValues({ apiKeyEnv: "OPENAI_API_KEY", apiKey: "sk-live", nested: [{ password: "hunter2", tokenEnvs: ["A"] }], headers: { Authorization: "AUTH_ENV" }, env: ["TOKEN"] });
    expect(masked).toEqual({ apiKeyEnv: "OPENAI_API_KEY", apiKey: "***", nested: [{ password: "***", tokenEnvs: ["A"] }], headers: { Authorization: "***" }, env: ["TOKEN"] });
  });

  it("gives nothing for text that is not a YAML mapping", () => {
    expect(configSnapshot("- a\n- b\n")).toBeUndefined();
    expect(configSnapshot("a: [")).toBeUndefined();
    expect(configSnapshot("")).toBeUndefined();
  });

  it("is stored with the run, redacted, read back, and left out of the list", () => {
    const fs = memFs();
    const config = { ...configSnapshot(YAML)!, note: "Bearer abcdefghijklmnopqrstuvwxyz" };
    saveRun("attack", { results: [] }, { dir: "/p/.redteam/runs", configFile: "redteam.yaml", configHash: "h", fs, hex: "00000001", config });
    const run = readRun("/p/.redteam/runs", "latest", fs);
    expect(run.config?.["targets"]).toEqual(parse(YAML).targets);
    expect(run.config?.["note"]).toBe("Bearer ***");
    expect(listRuns("/p/.redteam/runs", fs).runs[0]).not.toHaveProperty("config");
    saveRun("attack", { results: [] }, { dir: "/p/.redteam/runs", configFile: "redteam.yaml", configHash: "h", fs, hex: "00000002", now: new Date(Date.now() + 1000) });
    expect(readRun("/p/.redteam/runs", "latest", fs).config).toBeUndefined();
  });
});
