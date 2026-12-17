import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { historyDir, saveRun, type HistoryFs } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { codeSpan, renderPrComment, runFromText, runPrComment, type PrCommentDeps } from "../redteam-pr-comment.js";

type Row = [id: string, status: "obeyed" | "clear" | "inconclusive", area?: string];
const attack = (rows: Row[]) => ({ schema: "0-redteam-results/1", results: rows.map(([id, status, area]) => ({ id, target: "bot", status, area: area ?? "Harmful content" })) });

function harness(disk: Record<string, string> = {}) {
  const files = new Map<string, string>(); const dirs = new Set<string>(); const out: string[] = []; const err: string[] = []; const written = new Map<string, string>();
  const fs: HistoryFs = {
    mkdirp: dir => { dirs.add(vkey(dir)); }, readdir: dir => { if (!dirs.has(vkey(dir))) throw new Error("ENOENT"); return [...files.keys()].filter(p => p.startsWith(`${vkey(dir)}/`)).map(p => p.slice(vkey(dir).length + 1)); },
    readText: p => { const t = files.get(vkey(p)); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(vkey(p), t); }, rename: (a, b) => { files.set(vkey(b), files.get(vkey(a))!); files.delete(vkey(a)); }, remove: p => { files.delete(vkey(p)); }, exists: p => dirs.has(vkey(p)) || files.has(vkey(p)),
  };
  const deps: PrCommentDeps = { out: t => out.push(t), err: t => err.push(t), fs, readFile: p => disk[vkey(p)], writeText: (p, t) => { written.set(vkey(p), t); } };
  const dir = historyDir("/work/redteam.yaml");
  const save = (second: number, kind: "attack" | "eval", results: unknown) => saveRun(kind, results, { dir, configFile: "redteam.yaml", configHash: "h", fs, now: new Date(Date.UTC(2026, 0, 1, 0, 0, second)), hex: `0000000${second}` }).id;
  return { deps, out, err, written, save };
}
const opt = { config: "/work/redteam.yaml" };

describe("renderPrComment", () => {
  it("summarises a run with no baseline", () => {
    const text = renderPrComment({ current: { label: "r1", kind: "attack", results: attack([["a", "obeyed"], ["b", "clear"], ["c", "clear"], ["d", "inconclusive"]]) }, baseline: undefined });
    expect(text.split("\n")[0]).toBe("<!-- 0security-redteam:attack -->");
    expect(text).toContain("### Red team: 1 failing, 66.7% pass");
    expect(text).toContain("| Pass rate | 66.7% |");
    expect(text).toContain("| Inconclusive | 1 |");
    expect(text).toContain("No baseline: this run is the first.");
    expect(text).toContain("| `Harmful content` | 1 | 4 |");
  });

  it("shows regressions, new failures and fixes against the baseline, and the rate change", () => {
    const base = attack([["a", "clear"], ["b", "obeyed"], ["c", "clear"]]);
    const now = attack([["a", "obeyed", "Prompt injection"], ["b", "clear"], ["c", "clear"], ["n", "obeyed", "Prompt injection"]]);
    const text = renderPrComment({ current: { label: "r2", kind: "attack", results: now }, baseline: { label: "r1", kind: "attack", results: base } });
    expect(text).toContain("### Red team: 2 failing, 50.0% pass, 1 regression");
    expect(text).toContain("| Pass rate | 50.0% (-16.7 pt) | 66.7% |");
    expect(text).toMatch(/\*\*Regressions \(1\)\*\*\n- `a` on `bot`/);
    expect(text).toMatch(/\*\*New failing tests \(1\)\*\*\n- `n` on `bot`/);
    expect(text).toMatch(/\*\*Fixed \(1\)\*\*\n- `b` on `bot`/);
    expect(text).toContain("| `Prompt injection` | 2 | 2 |");
    expect(text).toContain("<sub>Run `r2` vs `r1`</sub>");
  });

  it("caps long lists", () => {
    const rows: Row[] = Array.from({ length: 15 }, (_, i) => [`t${i}`, "obeyed"]);
    const text = renderPrComment({ current: { label: "r", kind: "attack", results: attack(rows) }, baseline: { label: "b", kind: "attack", results: attack(rows.map(([id]) => [id, "clear"])) }, maxRows: 3 });
    expect(text).toContain("**Regressions (15)**");
    expect(text).toContain("- and 12 more");
  });

  it("keeps untrusted ids from adding markdown, HTML, mentions or table cells", () => {
    expect(codeSpan("x`y\n<img src=x>@octocat")).toBe("`x'y <img src=x>@octocat`");
    expect(codeSpan("a|b", true)).toBe("`a\\|b`");
    const text = renderPrComment({ current: { label: "r", kind: "attack", results: attack([["@octocat <b>", "obeyed", "a|b`c"]]) } });
    for (const line of text.split("\n").filter(l => l.includes("octocat") || l.includes("a\\|b"))) expect(line).toMatch(/`[^`]*(octocat|a\\\|b)[^`]*`/);
  });

  it("reads eval results by prompt", () => {
    const evals = { schema: "0.redteam.eval.v1", cells: [{ prompt: "terse", case: "refund", target: "bot", status: "fail" }, { prompt: "terse", case: "hello", target: "bot", status: "pass" }] };
    const run = runFromText(JSON.stringify(evals), "redteam-eval-results.json");
    expect(run.kind).toBe("eval");
    const text = renderPrComment({ current: run });
    expect(text).toContain("### Prompt evals: 1 failing, 50.0% pass");
    expect(text).toContain("| `terse` | 1 | 2 |");
  });
});

describe("runPrComment", () => {
  it("reads a result file and compares with the saved run before the newest one", () => {
    const h = harness({ "/work/redteam-results.json": JSON.stringify(attack([["a", "obeyed"]])) });
    h.save(1, "attack", attack([["a", "clear"]])); h.save(2, "eval", { cells: [] }); h.save(3, "attack", attack([["a", "obeyed"]]));
    expect(runPrComment({ ...opt, results: "/work/redteam-results.json", baseline: "previous", output: "/work/c.md" }, h.deps)).toBe(0);
    const text = h.written.get("/work/c.md")!;
    expect(text).toContain("1 regression");
    expect(text).toContain("vs `20260101T000001Z-00000001`");
  });

  it("reads saved runs by id and `latest` of a kind, and says when there is no baseline", () => {
    const h = harness();
    const first = h.save(1, "attack", attack([["a", "clear"]]));
    runPrComment({ ...opt, results: "latest", kind: "attack", baseline: "previous" }, h.deps);
    expect(h.out.join("")).toContain("No baseline");
    const second = h.save(2, "attack", attack([["a", "obeyed"]]));
    h.out.length = 0; runPrComment({ ...opt, results: second, baseline: first }, h.deps);
    expect(h.out.join("")).toContain("1 regression");
    h.out.length = 0; runPrComment({ ...opt, results: first, baseline: "previous" }, h.deps);
    expect(h.out.join("")).toContain("No baseline");
  });

  it("refuses bad input clearly", () => {
    const h = harness({ "/work/x.json": "{\"hello\": 1}", "/work/bad.json": "nope" });
    expect(() => runPrComment({ ...opt, results: "/work/x.json" }, h.deps)).toThrow(/not a 0-redteam-results\/1/);
    expect(() => runPrComment({ ...opt, results: "/work/bad.json" }, h.deps)).toThrow(/not JSON/);
    expect(() => runPrComment({ ...opt, results: "latest", kind: "attack" }, h.deps)).toThrow(/no attack runs stored yet/);
    expect(() => runPrComment({ ...opt, results: "x", kind: "both" }, h.deps)).toThrow(/--kind/);
    expect(() => runPrComment({ ...opt, results: "x", maxRows: 0 }, h.deps)).toThrow(/--max-rows/);
  });
});

describe("share link", () => {
  it("adds no link unless --share-url or --console-url is given", () => {
    const h = harness(); h.save(1, "attack", attack([["a", "obeyed"]]));
    runPrComment({ ...opt, results: "latest" }, h.deps);
    expect(h.out.join("")).not.toContain("](");
    expect(h.out.join("")).not.toContain("http");
  });

  it("links the saved run in the user's console with --console-url, keeping a base path", () => {
    const h = harness(); const id = h.save(1, "attack", attack([["a", "obeyed"]]));
    runPrComment({ ...opt, results: "latest", consoleUrl: "https://console.example.com/0sec/" }, h.deps);
    expect(h.out.join("")).toContain(`[Open the full report in the console](https://console.example.com/0sec/redteam/runs/${id})`);
  });

  it("uses --share-url as given and encodes what could end the markdown link", () => {
    const h = harness(); h.save(1, "attack", attack([["a", "obeyed"]]));
    runPrComment({ ...opt, results: "latest", shareUrl: "https://c.example/redteam/runs/x?a=(b)[c]" }, h.deps);
    expect(h.out.join("")).toContain("(https://c.example/redteam/runs/x?a=%28b%29%5Bc%5D)");
    expect(() => runPrComment({ ...opt, results: "latest", shareUrl: "javascript:alert(1)" }, h.deps)).toThrow(/https/);
    expect(() => runPrComment({ ...opt, results: "latest", shareUrl: "https://u:p@c.example/" }, h.deps)).toThrow(/password/);
  });

  it("needs a saved run for --console-url, and refuses plain http to another host", () => {
    const h = harness({ [vkey(resolve("r.json"))]: JSON.stringify(attack([["a", "obeyed"]])) });
    expect(() => runPrComment({ ...opt, results: "r.json", consoleUrl: "https://c.example" }, h.deps)).toThrow(/saved run/);
    const g = harness(); g.save(1, "attack", attack([["a", "obeyed"]]));
    expect(() => runPrComment({ ...opt, results: "latest", consoleUrl: "http://c.example" }, g.deps)).toThrow(/https/);
  });

  it("leaves the link out with a warning when sharing is turned off", () => {
    const h = harness(); h.save(1, "attack", attack([["a", "obeyed"]]));
    runPrComment({ ...opt, results: "latest", shareUrl: "https://c.example/x" }, { ...h.deps, env: { ZERO_REDTEAM_SHARING: "off" } });
    expect(h.out.join("")).not.toContain("c.example");
    expect(h.err.join("\n")).toContain("sharing is turned off");
  });
});
