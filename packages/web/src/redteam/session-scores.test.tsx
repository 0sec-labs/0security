import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SessionScores } from "./session-scores";

describe("session scores", () => {
  const base = { project: "test", revision: "orders-v3", pendingTraces: 2, excludedTraces: 0 };
  it("collapses sessions and preserves each window's event-time order", () => {
    const html = renderToStaticMarkup(<SessionScores sessions={{ ...base, windows: [
      { id: "a".repeat(64), status: "fail", passed: 1, traceIds: ["second", "first"] },
      { id: "b".repeat(64), status: "pass", passed: 1, traceIds: ["third"] },
    ] }} />);
    expect(html.match(/<details/g)).toHaveLength(3);
    expect(html).not.toContain(" open=");
    expect(html).toContain("1/2 passed");
    expect(html).toContain("Policy orders-v3");
    expect(html).toContain("1/2 turns passed");
    expect(html).toContain("2 pending traces");
    expect(html.indexOf("second")).toBeGreaterThan(0);
    expect(html.indexOf("second")).toBeLessThan(html.indexOf("first"));
  });
  it("shows no session pass rate while every window is open", () => {
    const html = renderToStaticMarkup(<SessionScores sessions={{ ...base, windows: [] }} />);
    expect(html).toContain("None scored");
    expect(html).not.toContain("passed");
  });
});
