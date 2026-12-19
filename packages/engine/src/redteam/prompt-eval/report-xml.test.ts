import { expect, it } from "vitest";
import { parseXmlDocument } from "./assertions/xml.js";
import { buildResults } from "./report.js";
import { renderEvalXml } from "./report-xml.js";

it("exports cell and metric details with safe markup and no local config or warnings", () => {
  const results = buildResults({
    toolVersion: "1", configHash: "hash", configPath: "sensitive-path", startedAt: "a", completedAt: "b", minPass: 1,
    stopped: false, warnings: ["sensitive-warning"], targets: [{ name: "bot", kind: "echo" }],
    cells: [{
      target: "bot", prompt: 'x" & y', case: "first", status: "fail", input: "<test>", reply: "\u0000\ud800</reply>🚀",
      score: 0, costUsd: 0, usage: { prompt: 2, completion: 4, total: 6 },
      assertions: [{ type: "script", metric: "accuracy", status: "fail", score: 0.25, detail: "A & B" }],
      attempts: [{ status: "fail", reason: "<error>" }],
    }],
    derivedMetrics: [{ name: "percent", formula: "accuracy * 100" }],
  });
  const xml = renderEvalXml(results);
  expect(parseXmlDocument(xml)).toMatchObject({ root: { name: "evaluation" } });
  expect(xml).toContain('<target target="bot"');
  expect(xml).toContain('prompt="x&quot; &amp; y"');
  expect(xml).toContain("<input>&lt;test&gt;</input>");
  expect(xml).toContain("<reply>&lt;/reply&gt;🚀</reply>");
  expect(xml).toContain('costUsd="0"');
  expect(xml).toContain('total="6"');
  expect(xml).toContain('score="0.25">A &amp; B</assertion>');
  expect(xml).toContain("<reason>&lt;error&gt;</reason>");
  expect(xml).toContain('mean="0.25" passRate="0"');
  expect(xml).toContain('<derived name="percent" value="25"/>');
  expect(xml).not.toContain("sensitive-");
});
