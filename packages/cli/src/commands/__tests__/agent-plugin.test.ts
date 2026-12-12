/**
 * Lint of the Claude Code and Codex plugin in plugins/0security: the manifests and both marketplace catalogs agree, each
 * skill follows the Agent Skills frontmatter rules, and what the skills tell an agent to use is real. Every MCP tool they
 * name is served by `redteam mcp`, every `0security ...` command and flag exists in the CLI tree, and every example
 * marked `# redteam.yaml` passes the config schema. A renamed tool, flag or key then fails here instead of in an editor.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseConfigText } from "@0/engine";
import { RedteamMcpServer } from "../redteam-mcp-server.js";
import { registerCommandTree } from "../tree.js";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PLUGIN = join(REPO, "plugins/0security");
const SKILLS = join(PLUGIN, "skills");
const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

interface Skill { dir: string; meta: Record<string, unknown>; body: string }
function loadSkill(dir: string): Skill {
  const text = readFileSync(join(SKILLS, dir, "SKILL.md"), "utf8");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${dir}/SKILL.md has no frontmatter`);
  return { dir, meta: parse(match[1]!) as Record<string, unknown>, body: match[2]! };
}
const skills = readdirSync(SKILLS).filter(name => statSync(join(SKILLS, name)).isDirectory()).sort().map(loadSkill);

const root = mkdtempSync(join(tmpdir(), "0-plugin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const toolNames = new Set(new RedteamMcpServer({ root }).tools().map(tool => tool.name));

function eagerProgram(): Command {
  const program = new Command().name("0security");
  registerCommandTree(program);
  return program;
}

/** The command a `0security a b c --flag` line names: the deepest matching subcommand, and the flags given to it. */
function resolveCommand(program: Command, words: string[]): { command: Command; path: string[]; flags: string[] } {
  let command = program; const path: string[] = [];
  for (const word of words) {
    if (word.startsWith("-")) break;
    const sub = command.commands.find(c => c.name() === word);
    if (!sub) break;
    command = sub; path.push(word);
  }
  return { command, path, flags: words.filter(word => /^--?[a-z]/i.test(word)).map(word => word.split("=")[0]!) };
}

describe("agent plugin (plugins/0security)", () => {
  it("has the same name, version and skills folder for Claude Code and Codex", () => {
    const claude = readJson(join(PLUGIN, ".claude-plugin/plugin.json"));
    const codex = readJson(join(PLUGIN, ".codex-plugin/plugin.json"));
    expect(claude["name"]).toBe("0security");
    expect(codex["name"]).toBe(claude["name"]);
    expect(codex["version"]).toBe(claude["version"]);
    expect(codex["skills"]).toBe("./skills/");
    expect(claude["version"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is listed by both marketplace catalogs at the repository root", () => {
    const claudeMarket = readJson(join(REPO, ".claude-plugin/marketplace.json"));
    const codexMarket = readJson(join(REPO, ".agents/plugins/marketplace.json"));
    const claudeEntry = (claudeMarket["plugins"] as { name: string; source: string }[]).find(p => p.name === "0security");
    const codexEntry = (codexMarket["plugins"] as { name: string; source: { source: string; path: string } }[]).find(p => p.name === "0security");
    expect(claudeEntry?.source).toBe("./plugins/0security");
    expect(codexEntry?.source).toEqual({ source: "local", path: "./plugins/0security" });
    expect(resolve(REPO, claudeEntry!.source)).toBe(resolve(PLUGIN));
  });

  it("starts only the local redteam MCP server, with no URL, environment or remote server", () => {
    const servers = readJson(join(PLUGIN, ".mcp.json"))["mcpServers"] as Record<string, Record<string, unknown>>;
    expect(servers).toEqual({ "0-redteam": { command: "0security", args: ["redteam", "mcp"] } });
    expect(resolveCommand(eagerProgram(), ["redteam", "mcp"]).path).toEqual(["redteam", "mcp"]);
  });

  it("has the four skills, each with valid frontmatter and Codex metadata", () => {
    expect(skills.map(s => s.dir)).toEqual(["0security-evals", "0security-redteam-config", "0security-targets", "0security-triage"]);
    for (const skill of skills) {
      expect(Object.keys(skill.meta).sort(), skill.dir).toEqual(["description", "name"]);
      expect(skill.meta["name"], skill.dir).toBe(skill.dir);
      expect(skill.dir).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(skill.dir.length).toBeLessThanOrEqual(64);
      const description = skill.meta["description"];
      expect(typeof description).toBe("string");
      expect((description as string).length, skill.dir).toBeGreaterThan(50);
      expect((description as string).length, skill.dir).toBeLessThanOrEqual(1024);
      expect(description as string).not.toMatch(/[<>]/);
      expect(skill.body.split("\n").length, skill.dir).toBeLessThan(500);
      const openai = parse(readFileSync(join(SKILLS, skill.dir, "agents/openai.yaml"), "utf8")) as { interface: { default_prompt: string } };
      expect(openai.interface.default_prompt).toContain(`$${skill.dir}`);
    }
  });

  it("names only MCP tools that `redteam mcp` serves, and only sibling skills that exist", () => {
    expect(toolNames.size).toBeGreaterThan(10);
    const dirs = new Set(skills.map(s => s.dir));
    for (const skill of skills) {
      for (const [, name] of skill.body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) expect(toolNames, `${skill.dir}: ${name}`).toContain(name);
      for (const [name] of skill.body.matchAll(/\b0security-[a-z-]+[a-z]\b/g)) expect(dirs, `${skill.dir}: ${name}`).toContain(name);
    }
  });

  it("uses only CLI commands and flags that exist", () => {
    const program = eagerProgram();
    let checked = 0;
    for (const skill of skills) {
      for (const [, line] of skill.body.matchAll(/`0security ([^`]+)`/g)) {
        const words = line!.split(/\s+/);
        const { command, path, flags } = resolveCommand(program, words);
        expect(path.length, `${skill.dir}: 0security ${line}`).toBeGreaterThan(0);
        const known = new Set(command.options.flatMap(option => [option.long, option.short]).filter(Boolean));
        for (const flag of flags) expect(known, `${skill.dir}: 0security ${line}`).toContain(flag);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  it("has example configs that pass the redteam.yaml schema", () => {
    let checked = 0;
    for (const skill of skills) {
      for (const [, block] of skill.body.matchAll(/```yaml\n(# redteam\.yaml\n[\s\S]*?)```/g)) {
        expect(() => parseConfigText(block!), skill.dir).not.toThrow();
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  it("keeps every file inside the plugin folder (no symbolic links, no paths out)", () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      expect(entry.isSymbolicLink(), path).toBe(false);
      return entry.isDirectory() ? walk(path) : [path];
    });
    const files = walk(PLUGIN);
    expect(files.length).toBeGreaterThan(10);
    expect(files.every(file => resolve(file).startsWith(resolve(PLUGIN)))).toBe(true);
  });
});
