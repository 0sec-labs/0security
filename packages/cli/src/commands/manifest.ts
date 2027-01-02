/**
 * Static description of every top-level command, so `0 --help`, unknown-command errors
 * and the "is this a known command" check need no command module. The lazy tree loads a
 * command's real implementation only when it is invoked (see lazy-tree.ts).
 *
 * `options` and `arguments` exist only so the root help line renders the same
 * `name [options] [arg]` term as the real command. `help-snapshot.test.ts` fails when
 * any entry drifts from the real tree.
 */
export interface TopLevelCommand {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly hidden?: boolean;
  /** The real command has options of its own. */
  readonly options?: boolean;
  /** Positional arguments in the real command's usage, for example `[path]`. */
  readonly arguments?: string;
}

/** Descriptions of the visible commands: the one copy the real groups and the root help share. */
export const GROUP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  test: "Test AI outputs against expected behavior using live models or recorded replies",
  improve: "Generate prompt alternatives and verify quality and savings on held-out cases",
  compare: "Compare two AI eval runs and report regressions and fixes",
  scan: "Scan a folder or git repository for security bugs; prints the findings as a report",
  "threat-model": "Draft the repository's threat model as a file for people to review (optionally as a pull request)",
  ci: "Set up 0security in CI: init writes a GitHub Actions workflow that scans pull requests",
  probe: "Send adversarial messages to a live model or agent endpoint and report the ones it obeys",
  redteam: "Test whether an agent obeys poisoned text: a fake MCP server that records its calls, and a judge that reads the recording",
  eval: "Evaluate tool-using agents with suites of paired security and utility cases on the redteam honeypot",
  prompts: "Version prompts kept as files in the repository: versions, labels such as production, diffs and rendering; offline",
  sbom: "Generate an SBOM from lockfiles, check one against known advisories, and scan model files and agent configuration",
  findings: "Browse findings and change their status",
  evidence: "Check that an evidence folder was signed with your key and is unchanged",
  verify: "Refutation-first formal verification, demo only: solvers search for counterexamples and replay them on example handlers; it cannot model your code yet",
  threads: "Start, follow and stop threads",
  sentinels: "Create, run and change Sentinels",
  skills: "Skills and extensions: list, add",
  models: "Models and provider connections",
  policy: "Central policy for runners: status of the signed policy a CI runner or managed machine applies",
  computers: "Remote environments that run 0",
  config: "Settings, API keys, team and setup checks (config doctor)",
  license: "License meter: count the active developers for the yearly true-up",
  login: "Sign in to 0security Cloud (free account for hosted attack generation): sends a one-time code to your email",
  logout: "Sign out of 0security Cloud: removes the stored account token",
  whoami: "Show the 0security Cloud account you are signed in as, its monthly limit and the last reported usage",
};

/** The only subcommands `--help` shows for each visible command. Everything else stays registered but hidden (see command-grammar.ts). */
export const VISIBLE_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  test: ["generate-cases", "generate-assertions", "import"],
  ci: ["init"],
  sbom: ["generate", "check", "licenses", "scan-models", "agent-config", "java-usage", "reachability"],
  evidence: ["verify"],
  findings: ["list", "show", "update", "import", "fix", "burndown", "verify", "metrics", "rollup", "evidence", "export-fixes", "report-draft", "reproduce", "context"],
  threads: ["list", "show", "send", "start", "stop"],
  sentinels: ["list", "run", "set", "bitbucket"],
  skills: ["list", "add"],
  models: ["list", "set", "connect"],
  policy: ["status", "refresh"],
  computers: ["list", "add", "stop"],
  config: ["get", "set", "doctor"],
  license: ["usage", "status"],
};

/** Visible subcommands that are groups of their own: their subcommands stay visible too. Every other subcommand's children are hidden. */
export const VISIBLE_NESTED_GROUPS: readonly string[] = ["sentinels bitbucket"];

export const TOP_LEVEL_COMMANDS: readonly TopLevelCommand[] = [
  { name: "test", aliases: [], description: GROUP_DESCRIPTIONS["test"]!, options: true },
  { name: "improve", aliases: [], description: GROUP_DESCRIPTIONS["improve"]!, options: true },
  { name: "compare", aliases: [], description: GROUP_DESCRIPTIONS["compare"]!, options: true, arguments: "<a> <b>" },
  { name: "scan", aliases: [], description: GROUP_DESCRIPTIONS["scan"]!, options: true, arguments: "[target]" },
  { name: "threat-model", aliases: [], description: GROUP_DESCRIPTIONS["threat-model"]!, options: true, arguments: "[folder]" },
  { name: "ci", aliases: [], description: GROUP_DESCRIPTIONS["ci"]! },
  { name: "probe", aliases: [], description: GROUP_DESCRIPTIONS["probe"]!, options: true, arguments: "<url>" },
  { name: "redteam", aliases: [], description: GROUP_DESCRIPTIONS["redteam"]! },
  { name: "eval", aliases: [], description: GROUP_DESCRIPTIONS["eval"]! },
  { name: "prompts", aliases: [], description: GROUP_DESCRIPTIONS["prompts"]! },
  { name: "sbom", aliases: [], description: GROUP_DESCRIPTIONS["sbom"]! },
  { name: "findings", aliases: [], description: GROUP_DESCRIPTIONS["findings"]!, options: true },
  { name: "evidence", aliases: [], description: GROUP_DESCRIPTIONS["evidence"]! },
  { name: "verify", aliases: [], description: GROUP_DESCRIPTIONS["verify"]!, options: true, arguments: "[target]" },
  { name: "threads", aliases: [], description: GROUP_DESCRIPTIONS["threads"]! },
  { name: "sentinels", aliases: [], description: GROUP_DESCRIPTIONS["sentinels"]! },
  { name: "skills", aliases: [], description: GROUP_DESCRIPTIONS["skills"]! },
  { name: "models", aliases: [], description: GROUP_DESCRIPTIONS["models"]! },
  { name: "policy", aliases: [], description: GROUP_DESCRIPTIONS["policy"]! },
  { name: "computers", aliases: [], description: GROUP_DESCRIPTIONS["computers"]! },
  { name: "config", aliases: [], description: GROUP_DESCRIPTIONS["config"]! },
  { name: "license", aliases: [], description: GROUP_DESCRIPTIONS["license"]! },
  { name: "logs", aliases: [], description: "Show the local debug logs that redteam and eval write (nothing is sent anywhere)", options: true, arguments: "[file]" },
  { name: "feedback", aliases: [], description: "Print a prefilled GitHub issue link for a bug or idea (nothing is sent; --open opens it)", options: true, arguments: "[message...]" },
  { name: "login", aliases: [], description: GROUP_DESCRIPTIONS["login"]!, options: true },
  { name: "logout", aliases: [], description: GROUP_DESCRIPTIONS["logout"]! },
  { name: "whoami", aliases: [], description: GROUP_DESCRIPTIONS["whoami"]! },
  // Implementation commands behind the grammar in command-grammar.ts: hidden.
  { name: "automation", aliases: [], description: "Discover templates, inspect saved automations, and run an automation", hidden: true },
  { name: "doctor", aliases: [], description: "Check local runtime prerequisites and suggest the next command", hidden: true, options: true },
  { name: "web", aliases: [], description: "Run the local browser console and operations workspace", hidden: true, options: true },
  // The model's shell commands for findings and delegation: thin clients of the per-agent loopback bridge (agent-bridge.ts). Hidden from help and docs.
  { name: "finding", aliases: [], description: "Record or update a finding from an agent's shell (agent interface)", hidden: true },
  { name: "agent", aliases: [], description: "Start and manage helper agents from an agent's shell (agent interface)", hidden: true },
  { name: "api", aliases: [], description: "Call a trusted engine API with deterministic JSON output (defaults to its handshake)", hidden: true, options: true, arguments: "[path]" },
];

export function findTopLevel(name: string): TopLevelCommand | undefined {
  return TOP_LEVEL_COMMANDS.find((command) => command.name === name || command.aliases.includes(name));
}
