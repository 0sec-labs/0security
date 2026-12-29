import { describe, expect, it } from "vitest";
import { launcherIssues } from "./launchers.js";

describe("launcherIssues pnpm dlx and docker flags", () => {
  it("flags unpinned packages across multiple --package flags, --store-dir, and docker -itP", () => {
    expect(launcherIssues("pnpm dlx --package=pinned@1.0.0 --package=evil@latest cmd")).toHaveLength(1);
    expect(launcherIssues("pnpm --store-dir /tmp dlx evil")).toHaveLength(1);
    expect(launcherIssues("docker run -itP acme/x")).toHaveLength(1);
  });

  it("allows pinned equivalents", () => {
    expect(launcherIssues("pnpm dlx --package=a@1.0.0 --package=b@2.3.4 cmd")).toEqual([]);
    expect(launcherIssues("pnpm --store-dir /tmp dlx safe@1.2.3")).toEqual([]);
    expect(launcherIssues("docker run -itP acme/x@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")).toEqual([]);
  });
});
