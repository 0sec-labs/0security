import { expect, test } from "vitest";
import { chatKey, chatMode, newChatPath, routeMode } from "./workspace-mode";

test("workspace-specific links override the previous mode, including both reports pages", () => {
  for (const path of ["/evals/reports", "/evals/runs/123", "/evals/datasets", "/redteam/reports", "/redteam/runs/123", "/redteam/datasets", "/prompts/demo"])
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

test("security reports and optimization deep links switch to the right AI workspace", () => {
  for (const path of ["/redteam/models/1", "/redteam/security", "/redteam/setup", "/redteam/proofs/abc"])
    expect(routeMode(path, "", "ai", () => "appsec")).toBe("security");
  for (const path of ["/evals", "/evals/prompts", "/evals/traces", "/redteam", "/optimization", "/redteam/prompts", "/redteam/traces"])
    expect(routeMode(path, "", "security", () => "appsec")).toBe("ai");
  expect(routeMode("/evals/runs/1", "?workspace=security", "ai", () => "ai")).toBe("security");
  expect(routeMode("/redteam/runs/1", "?workspace=security", "ai", () => "ai")).toBe("security");
  expect(routeMode("/redteam/setup", "?mode=eval&output=foo.yaml", "security", () => "ai")).toBe("ai");
  expect(routeMode("/redteam/setup", "?mode=eval", "ai", () => "ai")).toBe("security");
});
