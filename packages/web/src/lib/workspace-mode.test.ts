import { expect, test } from "vitest";
import { chatKey, chatMode, newChatPath, routeMode } from "./workspace-mode";

test("workspace-specific links override the previous mode, including both reports pages", () => {
  for (const path of ["/redteam/reports", "/redteam/runs/123", "/redteam/datasets", "/prompts/demo"])
    expect(routeMode(path, "", "appsec", () => "appsec")).toBe("ai");
  for (const path of ["/supply-chain", "/cryptography", "/reports", "/runs", "/findings/123", "/sentinels/abcd"])
    expect(routeMode(path, "", "ai", () => "ai")).toBe("appsec");
  expect(routeMode("/settings", "?section=appearance", "ai", () => "appsec")).toBe("ai");
  expect(routeMode("/settings", "?section=git", "ai", () => "ai")).toBe("appsec");
  expect(routeMode("/redteam-old", "", "appsec", () => "ai")).toBe("appsec");
});

test("new chat keeps AI context and retained sessions use the original host association", () => {
  const ids = [chatKey("local", "a/b")];
  const lookup = (id: string) => chatMode(ids, "local", id);
  expect(routeMode("/chats", new URL(newChatPath("ai"), "https://example.org").search, "appsec", lookup)).toBe("ai");
  expect(routeMode("/chats/saved/a%2Fb", "", "appsec", lookup)).toBe("ai");
  expect(routeMode("/chats/old", "", "ai", lookup)).toBe("appsec");
  expect(chatMode(ids, "remote", "a/b")).toBe("appsec");
  expect(chatMode(ids, "local", "live", "a/b")).toBe("ai");
});
