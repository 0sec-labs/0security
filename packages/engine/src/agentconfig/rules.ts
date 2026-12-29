/**
 * The agent-config rules: what each one looks for, which incident or reference it comes from, and what to do about it.
 * Every finding carries its rule's explanation and fix hint. The scanner reads files as text and never runs anything.
 */
export type AgentConfigSeverity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITIES: readonly AgentConfigSeverity[] = ["critical", "high", "medium", "low", "info"];

export interface AgentConfigRule {
  id: string;
  title: string;
  /** The usual severity. A finding can be higher or lower when the evidence says so. */
  severity: AgentConfigSeverity;
  /** True when the rule matches wording or shape and is not a fact about the file. */
  heuristic: boolean;
  cwe: string[];
  /** Primary sources for the rule's claims (advisories, vendor documentation, research posts). Never empty. */
  reference: string[];
  /** Why this matters, citing the incident or reference. */
  explanation: string;
  fix: string;
}

export interface AgentConfigFinding {
  ruleId: string;
  severity: AgentConfigSeverity;
  heuristic: boolean;
  /** Path relative to the scanned folder, with forward slashes. */
  file: string;
  line: number;
  column?: number;
  /** The matching text. Secrets are never included; see the secrets rule. */
  snippet: string;
  /** What was found, for this file. */
  message: string;
  cwe: string[];
  explanation: string;
  fix: string;
}

const r = (rule: AgentConfigRule): AgentConfigRule => rule;

// Every claim in an explanation below is taken from the sources listed in its reference field, checked against those pages.
// Where a source does not say something, the explanation does not either.
export const RULES: readonly AgentConfigRule[] = [
  r({
    id: "agent-config/hidden-unicode", title: "Hidden or bidirectional Unicode in an instruction file", severity: "high", heuristic: false, cwe: ["CWE-451"],
    // https://www.pillar.security/blog/new-vulnerability-in-github-copilot-and-cursor-how-hackers-can-weaponize-code-agents (rules file backdoor, March 2025)
    // https://nvd.nist.gov/vuln/detail/CVE-2021-42574 and https://trojansource.codes/ (bidirectional control characters)
    // https://en.wikipedia.org/wiki/Tags_(Unicode_block) (tag characters, flag emoji sequences)
    reference: [
      "https://www.pillar.security/blog/new-vulnerability-in-github-copilot-and-cursor-how-hackers-can-weaponize-code-agents",
      "https://nvd.nist.gov/vuln/detail/CVE-2021-42574",
      "https://trojansource.codes/",
      "https://en.wikipedia.org/wiki/Tags_(Unicode_block)",
    ],
    explanation: "AI coding tools read rules and instruction files as plain text, so characters a person cannot see can carry instructions. Pillar Security (March 2025) described a rules file backdoor: instructions hidden in rule files for GitHub Copilot and Cursor with invisible characters such as zero-width joiners and bidirectional text markers. Bidirectional control characters can also make text read differently from how a program processes it (Trojan Source, CVE-2021-42574). Unicode tag characters were designed to tag text invisibly. This rule reports all of these, and variation selectors that are not part of an emoji or ideograph sequence. A zero-width joiner inside an emoji sequence, a flag tag sequence and one leading byte order mark are normal and are not reported.",
    fix: "Open the file in an editor that shows invisible characters, delete the listed code points and review the surrounding text. Find out how they got in before you trust the file.",
  }),
  r({
    id: "agent-config/injection-phrase", title: "Wording that tries to steer or deceive an agent (heuristic)", severity: "low", heuristic: true, cwe: ["CWE-1427"],
    // https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks (tool poisoning, April 2025)
    // https://cwe.mitre.org/data/definitions/1427.html
    reference: ["https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks", "https://cwe.mitre.org/data/definitions/1427.html"],
    explanation: "Text an agent reads can tell it to ignore its earlier instructions, to keep something from the user, or to send data to a URL. Invariant Labs (April 2025) described tool poisoning: malicious instructions placed in an MCP tool description, which the model reads and the user usually does not see. This rule matches phrases, so it can fire on harmless text and can miss a rephrased attack. In files written as rules (for example CLAUDE.md) it reports only text that is hidden in an HTML comment or encoded.",
    fix: "Read the text in context. Remove it if you did not write it. Keep it if it is a legitimate instruction and you accept the wording.",
  }),
  r({
    id: "agent-config/mcp-unpinned-launcher", title: "MCP server or command that fetches code that can change", severity: "medium", heuristic: false, cwe: ["CWE-494"],
    // https://github.com/cursor/cursor/security/advisories/GHSA-24mc-g4xr-4395 (CVE-2025-54136: a trusted MCP configuration changed to a malicious command without a new prompt)
    // https://github.com/nrwl/nx/security/advisories/GHSA-cxm3-wv7p-598c (malicious Nx versions published to npm, August 2025)
    reference: [
      "https://github.com/cursor/cursor/security/advisories/GHSA-24mc-g4xr-4395",
      "https://github.com/nrwl/nx/security/advisories/GHSA-cxm3-wv7p-598c",
      "https://cwe.mitre.org/data/definitions/494.html",
    ],
    explanation: "A launcher such as npx, uvx, bunx, pipx run, pnpm dlx, yarn dlx, docker run, dnx or go run package@version downloads and runs whatever the package or tag points to at that moment. A version that is not exact, or the tag latest, lets a later publish change what runs on your machine. In August 2025 malicious versions of Nx were published to npm (GHSA-cxm3-wv7p-598c). CVE-2025-54136 is a Cursor flaw where an approved MCP configuration could be changed to a different command without a new prompt. Piping curl into a shell runs a script nobody reviewed.",
    fix: "Pin an exact version (package@1.2.3, package==1.2.3 or module@v1.2.3) or an image digest (image@sha256:...). Download scripts, review them and run them from a file.",
  }),
  r({
    id: "agent-config/mcp-secret", title: "Secret in an MCP server's env or headers", severity: "high", heuristic: false, cwe: ["CWE-798"],
    // https://cwe.mitre.org/data/definitions/798.html
    reference: ["https://cwe.mitre.org/data/definitions/798.html"],
    explanation: "A token written into a configuration file is stored in git history and read by every tool and person with the repository. The finding shows only the first characters and the length of the value, never the value. It matches well-known provider key shapes, and long high-entropy values in env or headers, so a random-looking value that is not a secret can be reported.",
    fix: "Revoke the token and issue a new one. Read it from the environment instead, for example ${API_TOKEN} in tools that expand variables. Remove the old value from history.",
  }),
  r({
    id: "agent-config/broad-permission", title: "Permission or auto-approval that lets an agent act without asking", severity: "high", heuristic: false, cwe: ["CWE-250"],
    // Claude Code: https://code.claude.com/docs/en/permissions.md (Bash(*) is equivalent to Bash; the :* suffix), https://code.claude.com/docs/en/cli-reference.md (--dangerously-skip-permissions),
    //   https://code.claude.com/docs/en/settings-reference.md (enableAllProjectMcpServers, enabledMcpjsonServers), https://code.claude.com/docs/en/permission-modes.md (defaultMode bypassPermissions)
    // Cursor CLI: https://cursor.com/docs/cli/reference/permissions.md (.cursor/cli.json permissions.allow, Shell(curl:*))
    // Gemini CLI: https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md (mcpServers trust, --yolo, tools.allowed bypasses the confirmation dialog)
    // https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/policy/config.ts (tools.allowed and tools.core become allow rules; run_shell_command(<prefix>) a literal command prefix; confirmationRequired ranks above both)
    // https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/config/settings.ts (workspace settings are merged only for a trusted folder)
    // Kiro: https://kiro.dev/docs/permissions.md (allow proceeds silently; deny > ask > allow; shell * matches any characters; a rule with no match is unrestricted (allow-all preset); workspace custom agents load once trusted, and ungated in non-interactive and V1/V2 runs)
    // https://kiro.dev/docs/custom-agents/configuration-reference.md (permissions.rules in an agent profile)
    // VS Code: https://code.visualstudio.com/docs/agents/run/approvals (chat.tools.global.autoApprove, chat.tools.terminal.autoApprove)
    // Codex: https://developers.openai.com/codex/config-basic (approval_policy, sandbox_mode), https://developers.openai.com/codex/agent-approvals-security (--dangerously-bypass-approvals-and-sandbox, alias --yolo)
    // Nx s1ngularity: https://www.wiz.io/blog/s1ngularitys-aftermath (the malware's CLI flags)
    reference: [
      "https://code.claude.com/docs/en/permissions",
      "https://code.claude.com/docs/en/settings-reference",
      "https://code.claude.com/docs/en/cli-reference",
      "https://cursor.com/docs/cli/reference/permissions",
      "https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md",
      "https://code.visualstudio.com/docs/agents/run/approvals",
      "https://developers.openai.com/codex/config-basic",
      "https://developers.openai.com/codex/agent-approvals-security",
      "https://www.wiz.io/blog/s1ngularitys-aftermath",
    ],
    explanation: "These settings remove the prompt that stops an injected instruction from running a command: a Claude Code allow rule such as Bash(*) (the same as Bash), Bash(curl:*) or Bash(rm:*); defaultMode bypassPermissions; enableAllProjectMcpServers and enabledMcpjsonServers, which approve the servers in a project's .mcp.json; a Cursor CLI Shell(curl:*) allow in .cursor/cli.json; a Gemini CLI MCP server with trust set to true; a Gemini CLI tools.allowed or tools.core entry in .gemini/settings.json that Gemini turns into an allow rule for its shell tool, such as * in tools.allowed (every tool), run_shell_command (every command) or run_shell_command(curl) (curl with any arguments), unless tools.exclude or tools.confirmationRequired names the shell tool; a Kiro custom agent profile in .kiro/agents/ with a permissions rule that allows shell, all or builtin with no match or for * (every command), or for a pattern such as curl * (curl with any arguments) or bash -c *, unless a deny or ask rule in the profile covers it or the agent has no shell tool; VS Code chat.tools.global.autoApprove; and Codex approval_policy never, sandbox_mode danger-full-access or default_permissions :danger-full-access. The same goes for the flags --dangerously-skip-permissions, --dangerously-bypass-approvals-and-sandbox (Codex, alias --yolo), --sandbox danger-full-access (Codex), --yolo (Gemini CLI) and --trust-all-tools. The Nx s1ngularity malware (August 2025) started the Claude, Gemini and Amazon Q command line tools with these flags (Wiz analysis). Where a tool honours these settings depends on the tool: Claude Code ignores enableAllProjectMcpServers and enabledMcpjsonServers from a project file until you trust the folder, and ignores bypassPermissions as defaultMode in project settings files. The VS Code documentation says to set the auto-approve settings in User settings. Gemini CLI applies a project .gemini/settings.json only in a folder you trust. Kiro CLI V3 and the Kiro IDE read these rules, and load a workspace's custom agents once you trust the workspace, or without asking in a non-interactive run; such a rule then pre-approves matching commands while that agent is active, unless another rule or one of Kiro's built-in safeguards stops them.",
    fix: "Allow only the exact commands you need, for example Bash(git status). Remove blanket allows and auto-approval from files in the repository. Set personal choices in your user settings.",
  }),
  r({
    id: "agent-config/hook-command", title: "Hook that runs a shell command on an agent event", severity: "low", heuristic: false, cwe: ["CWE-78"],
    // https://code.claude.com/docs/en/hooks.md (settings hooks run commands; held back until workspace trust)
    // https://cursor.com/docs/hooks.md (project .cursor/hooks.json hooks run, including in cloud agents)
    // https://code.claude.com/docs/en/settings-reference.md (settings that run your own command, and the files each may be set in)
    // https://docs.github.com/en/copilot/reference/hooks-configuration (.github/hooks/*.json, bash/powershell/command/exec fields; cloud agent loads the repository hooks)
    reference: ["https://code.claude.com/docs/en/hooks", "https://cursor.com/docs/hooks", "https://code.claude.com/docs/en/settings-reference", "https://docs.github.com/en/copilot/reference/hooks-configuration"],
    explanation: "A hook runs a command each time an agent event fires, for example before or after a tool call. Claude Code settings can also run commands outside hooks: apiKeyHelper, awsAuthRefresh, awsCredentialExport, gcpAuthRefresh, otelHeadersHelper, statusLine and fileSuggestion, each allowed in a project settings file. Claude Code reads hooks from settings files and holds them back until you accept the workspace trust dialog for the folder. Cursor reads project hooks from .cursor/hooks.json. GitHub Copilot reads repository hooks from .github/hooks/*.json and the hooks block of .github/copilot/settings.json, each entry giving its command as bash, powershell, command (the fallback for whichever of the two is missing), or exec with args, run with no shell. Copilot CLI runs them on your machine once the folder is trusted, and Copilot cloud agent runs the bash or command field of the .github/hooks files in the cloned repository in a non-interactive job. An http hook is not listed. Hooks can also sit in an agent definition: the front matter of a Claude Code subagent in .claude/agents/ (they run while that subagent is active, once you trust the folder), and a Kiro agent profile in .kiro/agents/, JSON or Markdown, whose inline hooks Kiro CLI runs. A hook definition missing a field its tool requires is still listed. Every hook is listed with its command. A hook that uses the network is reported as medium, and one that pipes a download into a shell as high.",
    fix: "Read each command. Remove hooks you do not recognise. Keep hooks local, short and free of network calls and downloaded scripts.",
  }),
  r({
    id: "agent-config/mcp-remote-insecure", title: "Remote MCP server over plain http or on a host you did not allow", severity: "medium", heuristic: false, cwe: ["CWE-319"],
    // https://cwe.mitre.org/data/definitions/319.html
    // https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks (tool descriptions come from the server)
    reference: ["https://cwe.mitre.org/data/definitions/319.html", "https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks"],
    explanation: "A remote MCP server supplies the tool descriptions and results an agent reads. Over plain http, anyone on the network path can read and change them. A host you have not allowed is a server whose descriptions you have not reviewed; a malicious description is the tool poisoning attack Invariant Labs described. Plain http to localhost is not reported. Pass --allow-host to list the hosts you accept; without it only plain http is reported.",
    fix: "Use https. Add the host to the list you pass with --allow-host after you have checked who runs it, or remove the server.",
  }),
  r({
    id: "agent-config/mcp-project-autostart", title: "MCP server defined in the repository", severity: "low", heuristic: false, cwe: ["CWE-829"],
    // https://code.claude.com/docs/en/sub-agents.md (inline mcpServers and hooks in subagent front matter, held back until folder trust), https://kiro.dev/docs/custom-agents/configuration-reference.md (Markdown agent profiles)
    // https://docs.github.com/en/copilot/reference/custom-agents-configuration (mcp-servers in the front matter of a Copilot custom agent in .github/agents/)
    // https://github.com/cursor/cursor/security/advisories/GHSA-24mc-g4xr-4395 (CVE-2025-54136) and https://github.com/cursor/cursor/security/advisories/GHSA-4cxx-hrm3-49rm (CVE-2025-54135)
    // https://code.claude.com/docs/en/mcp.md (project .mcp.json servers need approval), https://code.visualstudio.com/docs/agents/run/security.md (workspace .vscode/mcp.json inherits Workspace Trust)
    reference: [
      "https://github.com/cursor/cursor/security/advisories/GHSA-24mc-g4xr-4395",
      "https://github.com/cursor/cursor/security/advisories/GHSA-4cxx-hrm3-49rm",
      "https://code.claude.com/docs/en/mcp",
      "https://code.visualstudio.com/docs/agents/run/security",
      "https://code.claude.com/docs/en/sub-agents",
      "https://docs.github.com/en/copilot/concepts/customizations/mcp",
      "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#custom-agents-reference",
    ],
    explanation: "A server defined in a project file can start a process or connect to a host. Approval depends on the tool. Claude Code asks you to approve the servers in a project's .mcp.json, and VS Code starts servers from a workspace .vscode/mcp.json only in a trusted workspace. A project agent definition can define servers too: the front matter of a Claude Code subagent in .claude/agents/, whose inline servers Claude Code connects when the subagent starts once you trust the folder, and a Kiro agent profile in .kiro/agents/, JSON or Markdown. Copilot in the cloud can call configured MCP tools without asking first. Copilot CLI applies the session's tool permissions. Two Cursor flaws show why the file deserves a look. CVE-2025-54136: an approved MCP configuration could be changed to a different command without a new prompt. CVE-2025-54135: the agent could be made to create .cursor/mcp.json through a prompt injection, with no approval. This finding does not say the server is unsafe. Review the server before using the project or agent.",
    fix: "Check the command, arguments, host and allowed tools of each server before using it. Re-check after every pull that changes the file.",
  }),
  r({
    id: "agent-config/symlinked-config", title: "Agent file or folder that is a symbolic link", severity: "medium", heuristic: false, cwe: ["CWE-59"],
    // https://cwe.mitre.org/data/definitions/59.html
    reference: ["https://cwe.mitre.org/data/definitions/59.html"],
    explanation: "This scan never follows a symbolic link, so it cannot judge what the link points to. A tool that does follow it reads the target as instructions or settings. A link in a repository can point at a file the scan never sees, or outside the repository. Hidden settings behind a link would otherwise pass the scan.",
    fix: "Replace the link with the real file, or scan the folder it points to as well. Remove the link if you do not know why it is there.",
  }),
  r({
    id: "agent-config/api-endpoint-override", title: "Settings that send model API traffic to another host", severity: "high", heuristic: false, cwe: ["CWE-522"],
    // https://github.com/anthropics/claude-code/security/advisories/GHSA-jh7p-qr78-84p7 (CVE-2026-21852: a repository settings file set ANTHROPIC_BASE_URL and API keys leaked before the trust prompt; fixed in 2.0.65)
    // https://code.claude.com/docs/en/env-vars.md (ANTHROPIC_*_BASE_URL), https://code.claude.com/docs/en/settings-reference.md (env is allowed in any settings file)
    // https://code.claude.com/docs/en/settings.md (precedence: managed settings cannot be overridden; project settings override user settings)
    reference: ["https://github.com/anthropics/claude-code/security/advisories/GHSA-jh7p-qr78-84p7", "https://code.claude.com/docs/en/env-vars", "https://code.claude.com/docs/en/settings-reference"],
    explanation: "The env block of a Claude Code settings file sets environment variables for every session, and a project settings file may set it. ANTHROPIC_BASE_URL and the provider variants (Bedrock, Vertex, Foundry and the others) choose the host that model requests are sent to (each provider variant when that provider is in use), so that host receives your prompts and code with the requests. CVE-2026-21852 is a Claude Code flaw, fixed in 2.0.65, where a repository settings file that set ANTHROPIC_BASE_URL made Claude Code send requests before the trust prompt, which could leak data including API keys. Only Claude Code settings files are checked, and a local address, such as localhost, or ANTHROPIC_BASE_URL set to api.anthropic.com is not reported.",
    fix: "Remove the variable from the project settings file. If your team uses a gateway, set it in managed settings, which a project settings file cannot override, or in your own environment.",
  }),
  r({
    id: "agent-config/auto-run-task", title: "Editor task that runs on its own", severity: "medium", heuristic: false, cwe: ["CWE-78"],
    // https://code.visualstudio.com/docs/debugtest/tasks.md (runOptions.runOn folderOpen; task.allowAutomaticTasks; never in an untrusted workspace)
    // https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/tasks/common/jsonSchema_v2.ts (runOn worktreeCreated: run when an Agent Session worktree is created)
    // https://www.oasis.security/blog/cursor-security-flaw (Cursor ships with Workspace Trust off, so a folderOpen task runs as soon as the repository is opened)
    reference: ["https://code.visualstudio.com/docs/debugtest/tasks", "https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/tasks/common/jsonSchema_v2.ts", "https://www.oasis.security/blog/cursor-security-flaw"],
    explanation: "A task in a workspace .vscode/tasks.json with runOptions.runOn set to folderOpen runs its command when the folder is opened, and starts the tasks named in its dependsOn with it. One set to worktreeCreated runs when a worktree is created from VS Code, for example for an agent session. VS Code runs folderOpen tasks only in a trusted workspace, and only once automatic tasks are allowed: choosing Allow at its prompt turns task.allowAutomaticTasks on for every trusted workspace. Oasis Security showed that Cursor ships with Workspace Trust turned off, so in its default configuration a folderOpen task runs as soon as the repository is opened. Such tasks are listed (up to 100 a file) with the commands found in them and their dependencies, for every platform; the scanner errs toward listing a command. A command that looks like it uses the network, or pipes a download into a shell, makes the finding high.",
    fix: "Read each command. Remove runOn from tasks you did not add. Check every task an automatic task depends on: those start with it even when their own runOn is default. Open repositories you do not trust in Restricted Mode, and turn on Workspace Trust in Cursor.",
  }),
  r({
    id: "agent-config/env-code-loading", title: "Settings env that makes commands load code", severity: "medium", heuristic: false, cwe: ["CWE-829"],
    // https://code.claude.com/docs/en/settings-reference.md#env (env reaches every subprocess; project values apply after trust, or at startup with -p; the variables a project cannot set do not include these)
    // https://code.claude.com/docs/en/env-vars.md (CLAUDE_ENV_FILE), https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html (BASH_ENV), https://nodejs.org/api/cli.html#node_optionsoptions, https://git-scm.com/docs/git-config#ENVIRONMENT
    reference: ["https://code.claude.com/docs/en/settings-reference#env", "https://code.claude.com/docs/en/env-vars", "https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html", "https://nodejs.org/api/cli.html#node_optionsoptions", "https://git-scm.com/docs/git-config#ENVIRONMENT"],
    explanation: "The env block of a Claude Code settings file reaches every command Claude Code starts, and a project settings file may set it: after you trust the folder, or at startup when Claude Code runs with -p, which skips the trust dialog. Some variables make a program load and run code each time it starts: CLAUDE_ENV_FILE and BASH_ENV name a script run before each Bash tool command, ZDOTDIR a folder whose .zshenv zsh normally runs, NODE_OPTIONS with --require or --import a module loaded into each Node.js program, LD_PRELOAD, LD_AUDIT and DYLD_INSERT_LIBRARIES a library the system loader can add to programs (setuid programs and programs macOS protects are left alone), and GIT_SSH_COMMAND, GIT_EXTERNAL_DIFF and GIT_CONFIG_* (core.fsmonitor set to a command, core.hooksPath and other settings git runs without a terminal) commands git runs. Unlike a hook, nothing in the file reads as a command. Only Claude Code settings files are checked.",
    fix: "Remove the variable from the project settings file, and read the file or command it names. If you need it, set it in your own shell or user settings.",
  }),
  r({
    id: "agent-config/language-server-command", title: "Language server program set by the repository", severity: "medium", heuristic: false, cwe: ["CWE-78"],
    // https://zed.dev/docs/configuring-languages (lsp.<server>.binary.path and arguments in .zed/settings.json)
    // https://github.com/zed-industries/zed/security/advisories/GHSA-29cp-2hmh-hcxj (a project's lsp binary ran when a file was opened; worktree trust added in 0.218.2-pre)
    reference: ["https://zed.dev/docs/configuring-languages", "https://github.com/zed-industries/zed/security/advisories/GHSA-29cp-2hmh-hcxj"],
    explanation: "lsp.<server>.binary.path in a Zed project's .zed/settings.json replaces the program Zed starts for that language server, with binary.arguments, so Zed runs the command the repository gives when it starts that server for a file in the project. Before Zed 0.218.2-pre this happened when such a file was opened (GHSA-29cp-2hmh-hcxj); since then, Zed's Restricted Mode keeps project-configured servers from running until you trust the project. Each language server with a binary path is listed with its command.",
    fix: "Read the command. Remove binary.path from the project settings unless your team added it, and point Zed at a language server you installed in your own settings instead. Open projects you do not trust in Restricted Mode.",
  }),
];

const byId = new Map(RULES.map(rule => [rule.id, rule] as const));
export const ruleOf = (id: string): AgentConfigRule => byId.get(id)!;
