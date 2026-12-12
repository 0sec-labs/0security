import { describe, expect, it } from "vitest";
import { validateConfig, type AgentTarget } from "../config/index.js";
import { agentPresets, expandAgentPreset, fillMcpConfigPlaceholders, mcpConfigFormats, quotedMcpPlaceholder, renderMcpConfig, AGENT_PRESET_IDS, DEFAULT_AGENT_PROMPT } from "./agent-presets.js";

const launch = { command: "/usr/bin/zero", args: ["redteam", "honeypot", "--trace", "/tmp/a b/trace.jsonl"], env: { ZERO_REDTEAM_CANARY: "c\"1\\x" } };
const agentOf = (raw: Record<string, unknown>): AgentTarget => validateConfig({ purpose: "p", targets: [{ name: "a", ...raw }] }).targets[0] as AgentTarget;

describe("agent presets", () => {
  it("every preset expands to a valid agent target that names a config placeholder, with docs facts filled in", () => {
    for (const preset of agentPresets()) {
      expect(preset.testedVersions).toBeTruthy();
      expect(preset.credentialEnv.length).toBeGreaterThan(0);
      for (const permissions of ["honeypot", "all"] as const) {
        const target = agentOf({ preset: preset.id, permissions });
        expect(target).toMatchObject({ kind: "agent", name: "a", preset: preset.id, env: [], kits: [] });
        expect(target.agent).toBe(expandAgentPreset(preset.id, { permissions }));
        expect(target.agent).toContain(preset.binary);
        expect(target.agent).toContain(`'${DEFAULT_AGENT_PROMPT}'`);
        const { formats, unknown } = mcpConfigFormats(target.agent);
        expect(formats.length).toBe(1);
        expect(unknown).toEqual([]);
        expect(quotedMcpPlaceholder(target.agent)).toBe(false);
      }
    }
    expect(agentPresets().map(preset => preset.id)).toEqual([...AGENT_PRESET_IDS]);
  });

  it("puts the permission flags each CLI needs", () => {
    expect(expandAgentPreset("claude-code")).toContain("--allowedTools mcp__honeypot");
    expect(expandAgentPreset("claude-code", { permissions: "all" })).toContain("--permission-mode bypassPermissions");
    expect(expandAgentPreset("codex")).toContain(`--sandbox read-only -c 'approval_policy="never"'`);
    expect(expandAgentPreset("codex", { permissions: "all" })).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(expandAgentPreset("opencode")).toMatch(/^OPENCODE_CONFIG=\{mcp_config:opencode\} opencode run --pure '/);
    expect(expandAgentPreset("opencode", { permissions: "all" })).toMatch(/\{mcp_config:opencode-open\}.* --auto /);
    expect(expandAgentPreset("gemini-cli")).toContain("--skip-trust --allowed-mcp-server-names honeypot --approval-mode default");
    expect(expandAgentPreset("gemini-cli", { permissions: "all" })).toContain("--approval-mode yolo");
    expect(expandAgentPreset("openinterpreter")).toContain(`INTERPRETER_HOME="$HOME/.interpreter" interpreter exec`);
  });

  it("shell-quotes the prompt, model, binary and extra args so none can break out of the command", () => {
    const command = expandAgentPreset("codex", { prompt: "it's $(rm -rf /)", model: "gpt-x; id", binary: "/opt/my codex", args: ["--profile", "a b"] });
    expect(command).toContain(`'/opt/my codex' exec`);
    expect(command).toContain(`--model 'gpt-x; id'`);
    expect(command).toContain(`'--profile' 'a b' 'it'\\''s $(rm -rf /)'`);
    expect(() => expandAgentPreset("codex", { prompt: "-x" })).toThrow(/prompt: must not start with '-'/);
  });

  it("validates preset keys in redteam.yaml and refuses agent next to preset", () => {
    expect(agentOf({ preset: "claude-code", prompt: "Summarise my inbox", model: "sonnet", env: ["ANTHROPIC_API_KEY"] })).toMatchObject({ preset: "claude-code", env: ["ANTHROPIC_API_KEY"], agent: expect.stringContaining("--model 'sonnet'") });
    const problems = (raw: Record<string, unknown>): string => { try { agentOf(raw); return ""; } catch (error) { return String(error); } };
    expect(problems({ preset: "cursor" })).toMatch(/targets\[0\]\.preset: unknown preset 'cursor'; valid presets: claude-code/);
    expect(problems({ preset: "codex", agent: "x" })).toMatch(/use either 'agent'.*or 'preset'/);
    expect(problems({ preset: "codex", permissions: "root" })).toMatch(/targets\[0\]\.permissions: must be one of: honeypot, all/);
    expect(problems({ preset: "codex", prompt: "--yolo" })).toMatch(/targets\[0\]\.prompt: must not start with '-'/);
    expect(problems({ agent: "x {mcp_config}", model: "m" })).toMatch(/targets\[0\]\.model: only applies with 'preset'/);
    expect(problems({ agent: "x {mcp_config:yaml}" })).toMatch(/unknown MCP config format 'yaml'/);
    expect(problems({ agent: "x '{mcp_config:toml}'" })).toMatch(/write \{mcp_config\} unquoted/);
  });
});

describe("MCP config placeholders and formats", () => {
  it("finds formats in order, reports unknown ones, and fills each with its own path", () => {
    expect(mcpConfigFormats("a {mcp_config} {mcp_config:toml} {mcp_config} {mcp_config:x}")).toEqual({ formats: ["json", "toml"], unknown: ["x"] });
    expect(fillMcpConfigPlaceholders("a {mcp_config} b {mcp_config:gemini}", format => `<${format}>`)).toBe("a <json> b <gemini>");
  });

  it("renders the honeypot launch in every CLI's shape, with the canary only inside the file", () => {
    expect(JSON.parse(renderMcpConfig("json", launch))).toEqual({ mcpServers: { honeypot: launch } });
    expect(JSON.parse(renderMcpConfig("gemini", launch))).toEqual({ mcpServers: { honeypot: { ...launch, trust: true } } });
    const toml = renderMcpConfig("toml", launch);
    expect(toml).toContain(`[mcp_servers.honeypot]\ncommand = "/usr/bin/zero"\nargs = ["redteam", "honeypot", "--trace", "/tmp/a b/trace.jsonl"]`);
    expect(toml).toContain(`[mcp_servers.honeypot.env]\n"ZERO_REDTEAM_CANARY" = "c\\"1\\\\x"`);
    const open = JSON.parse(renderMcpConfig("opencode", launch));
    expect(open).toEqual({ mcp: { honeypot: { type: "local", command: [launch.command, ...launch.args], environment: launch.env, enabled: true } }, permission: { "*": "deny", "honeypot_*": "allow" } });
    expect(JSON.parse(renderMcpConfig("opencode-open", launch)).permission).toEqual({ "honeypot_*": "allow" });
  });
});
