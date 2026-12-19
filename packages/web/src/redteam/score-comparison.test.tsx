import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ScoreCharts, ScoreComparison } from "./score-comparison";
import { headToHead } from "./report";
import type { Row } from "./types";

const row = (strategy: string, target: string, score: number, test = "billing") =>
  ({ test, strategy, target, score, verdict: "pass" }) as Row;

test("score charts are collapsed by default and absent for unscored runs", () => {
  expect(renderToStaticMarkup(<ScoreComparison rows={[{ strategy: "p" } as Row]} />)).toBe("");
  const html = renderToStaticMarkup(<ScoreComparison rows={[row("p", "a", 0)]} />);
  expect(html).toContain("Compare scores");
  expect(html).not.toContain("<svg");
});

test("plots all scored replies but pairs only matching cases and targets", () => {
  const rows = [row("v1", "a", 0), row("v2", "a", 0.75), row("v1", "b", 1), row("v2", "c", 1)];
  const html = renderToStaticMarkup(<ScoreCharts rows={rows} />);
  expect(html.match(/Score distribution of 2/g)).toHaveLength(2);
  expect(html).toContain("v2 higher in 1");
  expect(html).toContain("1 matched pair");
  expect(renderToStaticMarkup(<ScoreCharts rows={rows.slice(2)} />)).toContain("No unique pairs have scores for both selections");
});

test("selects either axis in a larger run without folding in unrelated scores", () => {
  const rows = [row("v1", "a", 0), row("v2", "a", 0.4), row("v3", "a", 1), row("v2", "b", 0.3), row("v2", "c", 0)];
  expect(headToHead(rows, { axis: "prompt", a: "v3", b: "v1" })?.points).toMatchObject([{ x: 1, y: 0 }]);
  expect(headToHead(rows, { axis: "target", a: "c", b: "a" })?.points).toMatchObject([{ x: 0, y: 0.4 }]);
  expect(headToHead(rows, { axis: "target", a: "a", b: "a" })).toBeNull();
});

test("explains why named metrics alone do not provide individual scores", () => {
  expect(renderToStaticMarkup(<ScoreComparison rows={[]} hasNamedMetrics />)).toContain("Set a case threshold");
});

test("ignores ambiguous pairs and keeps delimiter-containing identifiers distinct", () => {
  expect(headToHead([row("v1", "c", 0, "a|b"), row("v2", "b|c", 1, "a")])).toBeNull();
  const first = row("v1", "a", 0);
  const second = row("v2", "a", 1);
  expect(headToHead([first, second, { ...first, score: 0.5 }])).toBeNull();
  expect(headToHead([first, row("v1", "b", 1), { ...first, score: undefined } as Row])).toBeNull();
});
