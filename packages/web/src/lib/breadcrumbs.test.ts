import { describe, expect, it, vi } from "vitest";

// No DOM in this package's vitest env: stub the two React primitives the hooks use so effects run synchronously.
const setters = { setLabel: vi.fn(), setActions: vi.fn() };
const cleanups: Array<() => void> = [];
let provided: unknown = setters;
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useContext: () => provided,
    useEffect: (effect: () => void | (() => void)) => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); },
  };
});

const { resolveCrumbs, useBreadcrumbLabel, useBreadcrumbActions } = await import("./breadcrumbs");

describe("resolveCrumbs", () => {
  const table: Array<[string, string, string | undefined, unknown]> = [
    ["/chats", "", undefined, null],
    ["/chats/abc", "", undefined, null],
    ["/findings", "", undefined, [{ label: "Findings" }]],
    ["/findings/fp1", "", undefined, [{ label: "Findings", to: "/findings" }, { label: "Finding" }]],
    ["/findings/fp1", "", "SQL injection", [{ label: "Findings", to: "/findings" }, { label: "SQL injection" }]],
    ["/sentinels", "", undefined, [{ label: "Automations" }]],
    ["/sentinels/s1", "", "Edge watch", [{ label: "Automations", to: "/sentinels" }, { label: "Edge watch" }]],
    ["/skills", "", undefined, [{ label: "Skills", to: "/skills" }, { label: "Installed" }]],
    ["/skills", "?tab=browse", undefined, [{ label: "Skills", to: "/skills" }, { label: "Browse" }]],
    ["/skills", "?skill=review", "Code review", [{ label: "Skills", to: "/skills" }, { label: "Installed", to: "/skills" }, { label: "Code review" }]],
    ["/skills/catalog/o~r~x", "", "Semgrep Scan", [{ label: "Skills", to: "/skills" }, { label: "Browse", to: "/skills?tab=browse" }, { label: "Semgrep Scan" }]],
    ["/extensions", "", undefined, [{ label: "Extensions" }]],
    ["/computers", "", undefined, [{ label: "Environments" }]],
    ["/evals", "", undefined, [{ label: "Evaluations" }]],
    ["/cryptography", "", undefined, [{ label: "Cryptography" }]],
    ["/supply-chain", "", undefined, [{ label: "Supply chain" }]],
    ["/redteam/setup", "", undefined, [{ label: "Red teaming" }]],
    ["/evals/setup", "?mode=eval&output=test.yaml", undefined, [{ label: "Evaluations", to: "/evals" }, { label: "Setup" }]],
    ["/evals/datasets", "", undefined, [{ label: "Datasets" }]],
    ["/evals/datasets/abc", "", "Tickets", [{ label: "Datasets", to: "/evals/datasets" }, { label: "Tickets" }]],
    ["/evals/prompts", "", undefined, [{ label: "Evaluations", to: "/evals" }, { label: "Prompt library" }]],
    ["/redteam/models", "", undefined, [{ label: "Model scans" }]],
    ["/redteam/proofs", "", undefined, [{ label: "Proofs" }]],
    ["/redteam/proofs/pf-0123456789abcdef", "", "Proof S01", [{ label: "Proofs", to: "/redteam/proofs" }, { label: "Proof S01" }]],
    ["/redteam/models/20261210T100000Z-0000abcd", "", "Dec 10, 10:00 AM", [{ label: "Model scans", to: "/redteam/models" }, { label: "Dec 10, 10:00 AM" }]],
    ["/evals/runs/20261201T100000Z-0000abcd", "", "Dec 1, 10:00 AM", [{ label: "Evaluations", to: "/evals" }, { label: "Dec 1, 10:00 AM" }]],
    ["/prompts", "", undefined, [{ label: "Evaluations", to: "/evals" }, { label: "Prompt files" }]],
    ["/prompts/support-reply", "", undefined, [{ label: "Evaluations", to: "/evals" }, { label: "Prompt files", to: "/prompts" }, { label: "support-reply" }]],
    ["/settings", "", undefined, [{ label: "Settings", to: "/settings" }, { label: "General" }]],
    ["/settings", "?section=appearance", undefined, [{ label: "Settings", to: "/settings" }, { label: "Appearance" }]],
    ["/settings", "?section=transcript", undefined, [{ label: "Settings", to: "/settings" }, { label: "Conversations" }]],
    ["/settings", "?section=bogus", undefined, [{ label: "Settings", to: "/settings" }, { label: "General" }]],
    ["/console/models", "", undefined, [{ label: "Settings", to: "/settings" }, { label: "Models" }]],
    ["/doctor/", "", undefined, [{ label: "Settings", to: "/settings" }, { label: "Diagnostics" }]],
    ["/team", "", undefined, [{ label: "Settings", to: "/settings" }, { label: "Members" }]],
  ];
  it.each(table)("%s%s (%s)", (path, search, label, expected) => {
    expect(resolveCrumbs(path, search, label)).toEqual(expected);
  });
  it("ignores blank labels", () => {
    expect(resolveCrumbs("/computers", "", "  ")).toEqual([{ label: "Environments" }]);
  });
});

describe("breadcrumb hooks", () => {
  it("publishes and clears the label", () => {
    useBreadcrumbLabel("Cloudflare");
    expect(setters.setLabel).toHaveBeenLastCalledWith("Cloudflare");
    cleanups.pop()!();
    expect(setters.setLabel).toHaveBeenLastCalledWith(undefined);
  });
  it("publishes and clears actions", () => {
    const node = "actions";
    useBreadcrumbActions(node);
    expect(setters.setActions).toHaveBeenLastCalledWith(node);
    cleanups.pop()!();
    expect(setters.setActions).toHaveBeenLastCalledWith(null);
  });
  it("is a no-op outside the shell", () => {
    provided = null;
    const before = cleanups.length;
    expect(() => { useBreadcrumbLabel("x"); useBreadcrumbActions(null); }).not.toThrow();
    expect(cleanups.length).toBe(before);
  });
});
