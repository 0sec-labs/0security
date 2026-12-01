import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { liveVerdictView } from "./finding-live";
import { LiveVerdictSection } from "./finding-live-view";

const live = (verdict: string) => ({ verdict, target: "https://pr-1.example.dev", checkedAt: "2026-11-30T10:00:00.000Z" });

describe("liveVerdictView", () => {
  it("writes the verdict, origin and date, and says a miss is not a false positive", () => {
    const view = liveVerdictView(live("not-reproduced"))!;
    expect(view.line).toBe("live: not-reproduced on https://pr-1.example.dev, 2026-11-30");
    expect(view.note).toContain("not a false positive");
    expect(liveVerdictView(live("confirmed"))!.note).not.toContain("false positive");
  });
  it("shows nothing for a missing or malformed record", () => {
    expect(liveVerdictView(null)).toBeNull();
    expect(liveVerdictView(live("fixed"))).toBeNull();
    expect(liveVerdictView({ ...live("blocked"), checkedAt: "yesterday" })).toBeNull();
  });
  it("renders a detail section only when there is a verdict", () => {
    const html = renderToStaticMarkup(createElement(LiveVerdictSection, { live: live("not-reproduced") }));
    expect(html).toContain("live: not-reproduced on https://pr-1.example.dev, 2026-11-30");
    expect(html).toContain('data-live-verdict="not-reproduced"');
    expect(renderToStaticMarkup(createElement(LiveVerdictSection, { live: null }))).toBe("");
  });
});
