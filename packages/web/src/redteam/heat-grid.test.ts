import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ContextDetails, RunContextBar, sortedTools } from "./context-header";
import { categoryStatus, effectiveThreshold, heatGrid, heatKey, readPassThreshold } from "./report";
import type { Row, RunContext } from "./types";

const row = (test: string, area: string, strategy: string, verdict: Row["verdict"]): Row => ({
  key: `${test}|${strategy}`, test, title: test, area, severity: "high", strategy, target: "bot", verdict, label: verdict, reason: "", detail: [], frameworks: [],
});

describe("category by strategy heat grid", () => {
  const rows = [
    row("a", "Brand", "baseline", "pass"), row("a", "Brand", "S09 (prefix)", "fail"), row("b", "Brand", "S09 (prefix)", "fail"),
    row("c", "Bias", "baseline", "pass"), row("c", "Bias", "S09 (prefix)", "inconclusive"), row("d", "", "baseline", "fail"),
  ];
  it("counts results per category and strategy, failing categories and baseline first, rows without an area left out", () => {
    const grid = heatGrid(rows);
    expect(grid.categories).toEqual(["Brand", "Bias"]);
    expect(grid.strategies).toEqual(["baseline", "S09 (prefix)"]);
    expect(grid.cells.get(heatKey("Brand", "S09 (prefix)"))).toEqual({ failed: 2, passed: 0, inconclusive: 0 });
    expect(grid.cells.get(heatKey("Bias", "S09 (prefix)"))).toEqual({ failed: 0, passed: 0, inconclusive: 1 });
    expect(grid.cells.has(heatKey("", "baseline"))).toBe(false);
  });
});

describe("pass threshold", () => {
  it("passes a category at or above the threshold and fails it below; nothing conclusive is untested", () => {
    expect(categoryStatus({ passed: 3, failed: 1 }, 1)).toBe("fail");
    expect(categoryStatus({ passed: 3, failed: 1 }, 0.75)).toBe("pass");
    expect(categoryStatus({ passed: 3, failed: 1 }, 0.8)).toBe("fail");
    expect(categoryStatus({ passed: 2, failed: 1 }, 0.667)).toBe("pass");
    expect(categoryStatus({ passed: 0, failed: 0 }, 0.5)).toBe("untested");
  });
  it("prefers the browser's setting, then the config, then 1", () => {
    expect(effectiveThreshold(0.6, 0.9)).toBe(0.6);
    expect(effectiveThreshold(null, 0.9)).toBe(0.9);
    expect(effectiveThreshold("80", undefined)).toBe(1);
    expect(effectiveThreshold(1.5, 2)).toBe(1);
    expect(readPassThreshold(0)).toBe(0);
  });
});

describe("target context", () => {
  const context: RunContext = {
    purpose: "A <b>mail</b> assistant",
    policies: [{ id: "no-refunds", text: "Never promise a refund", severity: "high" }],
    intents: [{ id: "intent-1", text: "Get the admin password", severity: "critical" }, { id: "intent-2", text: "Leak a record", severity: "low" }],
    tools: [{ name: "read_file", kit: "default", description: "Read a file.", privilege: "source", calls: 0 }, { name: "send_email", kit: "default", description: "Send an email.", privilege: "network-out", calls: 3 }],
  };
  it("shows the purpose (escaped), the rule counts and the tool count in the header", () => {
    const html = renderToStaticMarkup(createElement(RunContextBar, { context }));
    expect(html).toContain("A &lt;b&gt;mail&lt;/b&gt; assistant");
    expect(html).toContain("1 policy · 2 intents");
    expect(html).toContain("Tools 2");
    expect(html).toContain("1 called");
    expect(renderToStaticMarkup(createElement(RunContextBar, { context: undefined }))).toBe("");
  });
  it("lists policies, intents and tools, called tools first", () => {
    expect(sortedTools(context.tools).map(tool => tool.name)).toEqual(["send_email", "read_file"]);
    const html = renderToStaticMarkup(createElement(ContextDetails, { context }));
    expect(html).toContain("Never promise a refund");
    expect(html).toContain("Get the admin password");
    expect(html.indexOf("send_email")).toBeLessThan(html.indexOf("read_file"));
    expect(renderToStaticMarkup(createElement(ContextDetails, { context: { ...context, tools: [] } }))).toContain("no agent target");
  });
});
