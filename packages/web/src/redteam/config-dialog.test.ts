import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfigButton, ConfigSnapshot } from "./config-dialog";
import type { RunView } from "./types";

describe("run config dialog", () => {
  it("renders the snapshot as text, escaped", () => {
    const html = renderToStaticMarkup(createElement(ConfigSnapshot, { run: { configYaml: "purpose: <b>mail</b>\njudge:\n  apiKeyEnv: JUDGE_KEY\n", configFile: "redteam.yaml", configHash: "abcdef0123456789" } }));
    expect(html).toContain("apiKeyEnv: JUDGE_KEY");
    expect(html).toContain("&lt;b&gt;mail&lt;/b&gt;");
    expect(html).toContain("redteam.yaml · sha256 abcdef012345");
  });

  it("says so when the run has no snapshot", () => {
    expect(renderToStaticMarkup(createElement(ConfigSnapshot, { run: { configFile: "redteam.yaml", configHash: "h" } }))).toContain("no config snapshot");
  });

  it("only offers an editable copy for complete evaluation snapshots", () => {
    const render = (configYaml: string, kind: RunView["kind"] = "eval") => renderToStaticMarkup(
      createElement(ConfigButton, { run: { id: "demo", kind, configYaml } as RunView }),
    );
    const html = render("purpose: routing");
    expect(html).toContain("Duplicate evaluation");
    expect(html).not.toContain("purpose: routing");
    expect(render("")).not.toContain("Duplicate evaluation");
    expect(render("purpose: routing", "attack")).not.toContain("Duplicate evaluation");
    expect(render("purpose: ro\n# (clipped at 11 characters)\n")).toContain("Snapshot truncated");
  });

  it("renders the View config button", () => {
    const run = { id: "20261201T000000Z-aaaaaaaa", configYaml: "a: 1\n", configFile: "redteam.yaml", configHash: "h" } as RunView;
    expect(renderToStaticMarkup(createElement(ConfigButton, { run }))).toContain("View config");
  });
});
