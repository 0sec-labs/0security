import { describe, expect, it, vi } from "vitest";
import { FEEDBACK_ISSUE_URL, feedbackUrl, runFeedback } from "./feedback.js";

describe("0 feedback", () => {
  it("builds a prefilled issue URL from the message", () => {
    const url = new URL(feedbackUrl("Judge crashed on empty reply\nmore detail", { version: "1.2.3", platform: "darwin-arm64", node: "v22.0.0" }));
    expect(`${url.origin}${url.pathname}`).toBe(FEEDBACK_ISSUE_URL);
    expect(url.searchParams.get("title")).toBe("Judge crashed on empty reply");
    const body = url.searchParams.get("body")!;
    expect(body).toContain("more detail");
    expect(body).toContain("0security 1.2.3");
    expect(body).toContain("darwin-arm64");
  });

  it("prints the URL and sends nothing by default", async () => {
    const lines: string[] = [];
    const openBrowser = vi.fn(async () => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const url = await runFeedback("idea", {}, { out: (line) => lines.push(line), openBrowser });
    expect(openBrowser).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lines.at(-1)).toBe(url);
    fetchSpy.mockRestore();
  });

  it("opens the URL in the browser with --open, and still prints it", async () => {
    const lines: string[] = [];
    const openBrowser = vi.fn(async () => {});
    const url = await runFeedback(undefined, { open: true, title: "Custom" }, { out: (line) => lines.push(line), openBrowser });
    expect(openBrowser).toHaveBeenCalledWith(url);
    expect(new URL(url).searchParams.get("title")).toBe("Custom");
    expect(lines.at(-1)).toBe(url);
  });
});
