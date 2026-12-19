/**
 * The one place that decides where every command lives.
 *
 * A registrar is `(parent, name?) => void`, so moving a command is a one-line change
 * here; command modules never know their own path.
 *
 * The runtime registers commands through the lazy twin in `lazy-tree.ts`. This file is the
 * source of truth for `scripts/sync-cli-docs.mjs`, `scripts/check-docs-commands.mjs` and the
 * tests, and `help-snapshot.test.ts` keeps the two in step.
 */
import type { Command } from "commander";
import { HELP_GROUPS, NEW_HOME, adoptCommands, applyNewSurface, configureGroupedHelp, nest } from "./layout.js";

export { HELP_GROUPS, NEW_HOME, configureGroupedHelp };

import { registerFindingsCommand } from "./findings.js";
import { registerDoctorCommand } from "./doctor.js";
import { registerDashboardCommand } from "./dashboard.js";
import { registerTeamCommand } from "./team.js";
import { registerLicenseCommand } from "./license.js";
import { registerDbCommand } from "./db.js";
import { registerWorkflowCommand } from "./workflow.js";
import { registerApiCommand } from "./api.js";
import { registerReportsCommand } from "./reports.js";
import { registerWorkerCommand } from "./worker.js";
import { registerConfigCommand } from "./config.js";
import { registerUpgradeCommand } from "./upgrade.js";
import { registerWorkbenchCommand } from "./workbench.js";
import { registerMissionsCommand } from "./missions.js";
import { registerFindingsExportCommand } from "./findings-export.js";
import { registerFindingsKeysCommand } from "./findings-keys.js";
import { registerFindingsReportDraftCommand } from "./findings-report-draft.js";
import { registerFindingsMetricsCommand } from "./findings-metrics.js";
import { registerFindingsEvidenceCommand } from "./findings-evidence.js";
import { registerFindingsExportFixesCommand } from "./findings-export-fixes.js";
import { registerFindingsReproduceCommand } from "./findings-reproduce.js";
import { registerFindingsImportCommand } from "./findings-import.js";
import { registerFindingsRollupCommand } from "./findings-rollup.js";
import { registerFindingsContextCommand } from "./findings-context.js";
import { registerFixCommand } from "./fix.js";
import { registerBurndownCommand } from "./burndown.js";
import { registerVerifyCommand } from "./verify.js";
import { registerVariantsCommand } from "./variants.js";
import { registerFindingsUploadCommand } from "./findings-upload.js";
import { registerFindingsPushCommand } from "./findings-push.js";
import { registerFindingsIssuesCommand } from "./findings-issues.js";
import { registerFindingsReviewCommentsCommand } from "./findings-review-comments.js";
import { registerSentinelsCommand } from "./sentinels.js";
import { registerAutomationManageCommands } from "./automation-manage.js";
import { registerSkillsCommand } from "./skills.js";
import { registerConnectionsCommand } from "./connections.js";
import { registerModelsCommand } from "./models.js";
import { registerGithubCommand } from "./github.js";
import { registerUsageCommand } from "./usage.js";
import { registerAuditLogCommand } from "./audit-log.js";
import { registerScanCommand } from "./scan.js";
import { registerThreatModelCommand } from "./threat-model.js";
import { registerCiCommand } from "./ci-init.js";
import { registerSbomCommand } from "./sbom.js";
import { registerEvidenceCommand } from "./evidence.js";
import { registerFormalVerifyCommand } from "./formal-verify.js";
import { registerProbeCommand } from "./probe.js";
import { registerRedteamCommand } from "./redteam.js";
import { registerLoginCommand, registerLogoutCommand, registerWhoamiCommand } from "./cloud-auth.js";
import { registerTestCommand, registerImproveCommand, registerCompareCommand } from "./ai-testing.js";
import { registerEvalCommand } from "./eval.js";
import { registerPromptsCommand } from "./prompts.js";
import { registerPolicyCommand } from "./policy.js";
import { registerAgentBridgeCommand, registerFindingBridgeCommand } from "./agent-bridge.js";
import { registerLogsCommand } from "./logs.js";
import { registerFeedbackCommand } from "./feedback.js";

export function registerCommandTree(program: Command): void {
  registerTestCommand(program);
  registerImproveCommand(program);
  registerCompareCommand(program);
  registerScanCommand(program);
  registerThreatModelCommand(program);
  registerCiCommand(program);
  registerSbomCommand(program);
  registerProbeCommand(program);
  registerRedteamCommand(program);
  registerEvalCommand(program);
  registerPromptsCommand(program);
  // Evidence.
  registerReportsCommand(program);
  registerFindingsCommand(program);
  registerEvidenceCommand(program);
  registerFormalVerifyCommand(program);
  nest(program, "findings", [registerFindingsExportCommand, registerFindingsKeysCommand, registerFindingsImportCommand, (parent) => registerFixCommand(parent), (parent) => registerBurndownCommand(parent), (parent) => registerVerifyCommand(parent), (parent) => registerVariantsCommand(parent), (parent) => registerFindingsUploadCommand(parent), (parent) => registerFindingsPushCommand(parent),(parent) => registerFindingsIssuesCommand(parent), (parent) => registerFindingsReviewCommentsCommand(parent), (parent) => registerFindingsReportDraftCommand(parent), (parent) => registerFindingsEvidenceCommand(parent), (parent) => registerFindingsExportFixesCommand(parent), (parent) => registerFindingsMetricsCommand(parent), (parent) => registerFindingsRollupCommand(parent), (parent) => registerFindingsReproduceCommand(parent), (parent) => registerFindingsContextCommand(parent)]);
  registerWorkflowCommand(program); // also registers `chats` and `automation`
  registerMissionsCommand(program);
  nest(program, "automation", [(parent) => registerAutomationManageCommands(parent)]);
  registerSentinelsCommand(program);

  // Surfaces and operations.
  registerDashboardCommand(program);
  registerApiCommand(program);
  registerFindingBridgeCommand(program); // hidden: `finding` / `agent` are the model's shell commands (agent-bridge.ts)
  registerAgentBridgeCommand(program);
  registerWorkerCommand(program);
  registerTeamCommand(program);
  registerDoctorCommand(program);
  registerUpgradeCommand(program);
  registerDbCommand(program);
  registerConfigCommand(program);
  registerLicenseCommand(program);
  registerConnectionsCommand(program);
  registerModelsCommand(program);
  registerPolicyCommand(program);
  registerGithubCommand(program);
  registerUsageCommand(program);
  registerAuditLogCommand(program);
  registerWorkbenchCommand(program);
  registerLogsCommand(program);
  registerFeedbackCommand(program);

  // Skills are a first-class page in the web UI, so they are a first-class group here.
  registerSkillsCommand(program);

  // The 0security Cloud account (hosted attack generation).
  registerLoginCommand(program);
  registerLogoutCommand(program);
  registerWhoamiCommand(program);

  adoptCommands(program);
  for (const command of program.commands) applyNewSurface(command);
}
