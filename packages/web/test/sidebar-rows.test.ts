import { describe, expect, test } from "vitest";
import { folderMonogram, folderName, threadShelf, threadSubline } from "../src/lib/sidebar-rows";
import { formatRelativeAge } from "../src/lib/relative-time";

describe("age", () => {
  const now = Date.parse("2026-01-10T00:00:00Z");
  test("compact units", () => {
    expect(formatRelativeAge(now - 30_000, now)).toBe("now");
    expect(formatRelativeAge(now - 5 * 60_000, now)).toBe("5m");
    expect(formatRelativeAge(now - 3 * 3600_000, now)).toBe("3h");
    expect(formatRelativeAge(now - 2 * 86400_000, now)).toBe("2d");
    expect(formatRelativeAge(now - 9 * 86400_000, now)).toBe("1w");
    expect(formatRelativeAge(Number.NaN, now)).toBe("");
  });
});

describe("thread subline", () => {
  test("attention wins, else folder and computer", () => {
    expect(threadSubline({ attention: "Waiting for you", workspacePath: "/x/app", computer: "Mac" })).toEqual({ kind: "needs-you", text: "Waiting for you", folder: "app" });
    expect(threadSubline({ workspacePath: "/x/app/", computer: "Mac" })).toEqual({ kind: "place", folder: "app", computer: "Mac" });
    expect(threadSubline({ computer: "Mac" })).toEqual({ kind: "place", folder: "", computer: "Mac" });
    expect(folderName("C:\\a\\b")).toBe("b");
    expect(folderMonogram("live")).toBe("L");
  });
});

describe("thread shelves", () => {
  const now = Date.parse("2026-02-01T00:00:00Z");
  const base = { automation: false, waiting: false, selected: false, timestamp: now, now };
  test("only quiet old threads settle and only automation runs go to Automations", () => {
    expect(threadShelf(base)).toBe("main");
    expect(threadShelf({ ...base, timestamp: now - 15 * 24 * 3600_000 })).toBe("settled");
    expect(threadShelf({ ...base, automation: true })).toBe("automations");
    expect(threadShelf({ ...base, timestamp: 0, waiting: true })).toBe("main");
    expect(threadShelf({ ...base, timestamp: 0, selected: true, automation: true })).toBe("main");
  });
});
