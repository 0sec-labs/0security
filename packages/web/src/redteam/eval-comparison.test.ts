import { expect, test } from "vitest";
import { evalComparison } from "./eval-comparison";
import type { Row } from "./types";

const row = (fields: Partial<Row>) => ({ target: "a", strategy: "p", verdict: "pass", ...fields }) as Row;

test("compares prompt and target pairs without treating missing measurements as zero", () => {
  const groups = evalComparison([
    row({ costUsd: 0, costSource: "reported", latencyMs: 200 }),
    row({ verdict: "inconclusive" }),
    row({ target: "b", costUsd: 0.01, costSource: "estimated" }),
    row({ target: "b", costUsd: 0, costSource: "cached", verdict: "fail" }),
    row({ strategy: "v2", costUsd: 0, verdict: "inconclusive" }),
  ]);
  expect(groups).toHaveLength(3);
  expect(groups[0]).toMatchObject({ rate: 1, count: 2, conclusive: 1, latency: { count: 1, mean: 200 }, meanCost: null, coverage: { priced: 1 } });
  expect(groups[1]).toMatchObject({ rate: 0.5, meanCost: 0.005, coverage: { source: "mixed" }, latency: null });
  expect(groups[2]).toMatchObject({ rate: null, meanCost: 0, coverage: { source: "unspecified" } });
});

test("groups observed deployments separately from each other and unknown routes", () => {
  const groups = evalComparison([row({ gateway: { deployment: "blue" } }), row({ gateway: { deployment: "green" }, verdict: "fail" }), row({})]);
  expect(groups.map(g => [g.deployment, g.rate])).toEqual([["blue", 1], ["green", 0], [undefined, 1]]);
});
