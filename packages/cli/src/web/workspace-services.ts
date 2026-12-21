import { appendRunMetric } from "../run-metrics.js";
import { osecDB, SentinelStore, type EngagementDocumentStore, type ReplicaLiveness, type SentinelDataStore, type WorkflowDefinitionStore } from "@0/engine/storage";
import { randomUUID } from "node:crypto";
import { homeStateDir, toShareSafeFindings } from "@0/engine/shared";
import { findingFromRow } from "../state/findings-data.js";
import { RemoteProviderRelayBroker } from "./remote-provider-relay.js";
import { ConsoleGateway } from "./console-gateway.js";
import { SkillsStore } from "./skills.js";
import { EngagementStore } from "./engagements.js";
import { WebOperatorServices } from "./operator-services.js";
import { WebWorkflowService } from "./workflows.js";
import { WorkflowEngineService } from "../workflow-engine-service.js";
import { GitHubPublicationAuth } from "./github-auth.js";
import { WebSentinelService } from "./sentinels.js";
import { SentinelRedteam } from "./sentinel-redteam.js";
import { consoleJobs } from "./redteam-jobs-routes.js";
import type { TeamAuth } from "./team-auth.js";
import type { UpdateManager } from "./update-manager.js";
import { getSettings } from "../state/settings-store.js";
import { archiveIdleSessions } from "../state/session-store.js";
import { ThreadOwnedElsewhereError, type ThreadReplicator } from "./thread-replication.js";

/**
 * Restore a Sentinel's standing Thread. With shared Threads it follows the Thread rule: taken over when its owner is
 * gone, reported (never copied) when another live replica owns it.
 */
export async function reopenMission(gateway: Pick<ConsoleGateway, "resume">, id: string, threads?: Pick<ThreadReplicator, "locate" | "locateSaved">): Promise<{ id: string }> {
  if (threads) {
    const where = await threads.locate(id);
    if (where.kind === "local") return { id };
    if (where.kind === "remote") throw new ThreadOwnedElsewhereError(id, where.owner);
    const saved = await threads.locateSaved(id);
    if (saved.kind === "remote") throw new ThreadOwnedElsewhereError(id, saved.owner);
  }
  return { id: (await gateway.resume(id)).id };
}

/** The Sentinel runner's send: keeps the `queue` mode so a trigger firing into a busy standing thread waits its turn instead of failing with 409. */
export function sendToMission(gateway: Pick<ConsoleGateway, "send">, id: string, text: string, author?: { userId: string; displayName: string }, mode?: "queue", automated?: boolean) {
  return gateway.send(id, { text, ...(mode ? { mode } : {}) }, author, automated ? { automated: true } : undefined);
}

/** Creates a thread for a Sentinel. The Sentinel's folder is not accepted by `create`, so it is applied with `configure` straight afterwards (a first message waits for it). */
export function createMission(gateway: Pick<ConsoleGateway, "create" | "configure">, input: Record<string, unknown>): { id: string } {
  const { workspacePath, ...rest } = input;
  const session = gateway.create(rest);
  if (typeof workspacePath === "string" && workspacePath) void gateway.configure(session.id, { workspacePath }).catch(() => { /* The first message reports a folder that cannot be opened. */ });
  return session;
}

/** Opt-in idle archive that never touches a Sentinel's standing thread. */
export async function archiveIdleExceptAgentThreads(days: number, dbPath: string | undefined, stateDir: string | undefined, shared?: SentinelDataStore): Promise<number> {
  const store = shared ?? new SentinelStore(dbPath);
  try {
    const protectedIds = new Set((await store.list()).flatMap(agent => agent.status !== "archived" && agent.homeMissionId ? [agent.homeMissionId] : []));
    return archiveIdleSessions(days, stateDir, { protectedIds });
  } finally { if (!shared) await store.close(); }
}

type Options = { /** Thread leases and transcripts shared by several replicas; owned by the caller. */ threads?: ThreadReplicator; mayPollSentinels?: () => boolean; /** Sentinel and workflow stores shared by several replicas; owned by the caller. */ stores?: { sentinels: SentinelDataStore; workflows: WorkflowDefinitionStore; /** Shared reports, per canonical workspace. */ engagements?: (workspace: string) => EngagementDocumentStore }; /** Replica leases for the shared stores. */ lease?: ReplicaLiveness; updates?: UpdateManager; relayEpoch?: string; auth: TeamAuth; controlToken: string; engineBearer?: string; dbPath?: string; stateDir?: string; workspace?: string; allowApply?: boolean; timeCapMs: number; costCapUsd: number; sourceReviewScanners?: string[]; sourceReviewRules?: string[] };
export async function createWorkspaceServices(options: Options) {
  const skills = new SkillsStore({ workspace: options.workspace ?? process.cwd(), stateDir: options.stateDir ?? homeStateDir(), team: options.auth.enabled });
  const remoteProviderRelays = new RemoteProviderRelayBroker({ epoch: options.relayEpoch ?? randomUUID() });
  const gateway = new ConsoleGateway({ ...(options.threads ? { threadReplication: options.threads } : {}), allowChatGptPlan: !options.auth.enabled, remoteProviderRelays, dbPath: options.dbPath, ...(options.stores ? { workflowStore: options.stores.workflows } : {}), projectPath: options.workspace, sourceReviewTimeoutMs: options.timeCapMs,
    sourceReviewCostCapUsd: options.costCapUsd, sourceReviewWorkspace: options.workspace, sourceReviewScanners: options.sourceReviewScanners, sourceReviewRules: options.sourceReviewRules,
    skillAuthoring: (author, workspaceRoot) => { const actor = author ? options.auth.lookupUser(author.userId) : null; return skills.authoring({ canWrite: !options.auth.enabled || Boolean(actor && actor.role !== "viewer"), allowHostEdits: !options.auth.enabled || actor?.role === "owner" }, options.auth.enabled ? undefined : workspaceRoot); },
    skillDiscoveryOptions: workspaceRoot => ({ ...skills.discoveryOptions(), ...(options.auth.enabled ? {} : { projectRoot: workspaceRoot }) }),
    ...(options.stateDir ? { homeDir: options.stateDir } : {}),
  });
  options.threads?.attach(gateway);
  // Opt-in sweep (archiveIdleDays; 0 = off). Deferred so it never delays startup; failures are ignored.
  setTimeout(() => { try { void archiveIdleExceptAgentThreads(getSettings().archiveIdleDays, options.dbPath, options.stateDir, options.stores?.sentinels).catch(() => undefined); } catch { /* best effort */ } }, 0).unref();
  const engagements = new EngagementStore({ workspace: options.workspace ?? process.cwd(), dbPath: options.dbPath, ...(options.stateDir ? { stateDir: options.stateDir } : {}), ...(options.stores?.engagements ? { store: options.stores.engagements } : {}) });
  const operator = new WebOperatorServices({ allowChatGptPlan: !options.auth.enabled, updates: options.updates });
  let workflows: WebWorkflowService | undefined;
  let engine: WorkflowEngineService | undefined;
  let github: GitHubPublicationAuth | undefined;
  let sentinels: WebSentinelService | undefined;
  const dispose = async () => {
    const actions = [() => remoteProviderRelays.dispose(),() => engine?.dispose(), () => sentinels?.dispose(), () => gateway.closeAll(), () => workflows?.dispose(), () => operator.dispose(), () => github?.dispose()];
    let failure: unknown;
    for (const action of actions) { try { await action(); } catch (cause) { failure ??= cause; } }
    if (failure) throw failure;
  };
  try {
    workflows = new WebWorkflowService({ dbPath: options.dbPath, ...(options.stores ? { store: options.stores.workflows } : {}) });
    const workflow = workflows;
    gateway.attachWorkflowLifecycle({ invoke: (sessionId, name, args, capabilities) => workflow.invokeLifecycle(sessionId, name, args) });
    engine = new WorkflowEngineService({ token: options.engineBearer ?? options.controlToken, workspace: options.workspace, allowApply: options.allowApply, dbPath: options.dbPath, timeCapMs: options.timeCapMs, costCapUsd: options.costCapUsd }, { gateway, workflows: workflow });
    await engine.ready;
    github = new GitHubPublicationAuth();
    sentinels = new WebSentinelService({ ...(options.mayPollSentinels ? { mayPoll: options.mayPollSentinels } : {}), ...(options.stores ? { stores: options.stores } : {}), ...(options.lease ? { lease: options.lease } : {}), metrics: appendRunMetric, dbPath: options.dbPath, missions: {
      // `workspacePath` is not a create-time field of the gateway; it is applied right after, and the first send waits for it.
      create: input => createMission(gateway, input),
      send: (id, text, author, mode, automated) => sendToMission(gateway, id, text, author, mode, automated),
      pendingDecisions: id => gateway.get(id).pendingDecisions.length,
      subscribe: (id, listener) => gateway.subscribe(id, event => listener(event as unknown as { type: string })),
      cancel: id => gateway.cancel(id),
      removeQueued: (id, messageId) => gateway.removeQueued(id, messageId),
      resumeQueue: (id, messageId) => gateway.sendQueuedNow(id, messageId),
      usage: id => gateway.get(id).usage,
      exists: id => { try { gateway.get(id); return true; } catch { return false; } },
      thread: id => {
        try {
          const snapshot = gateway.get(id);
          const last = [...snapshot.messages].reverse().find(message => message.role === "assistant");
          const text = last ? last.content.map(block => block.type === "text" ? block.text : "").join(" ") : "";
          const clean = text.replace(/\s+/g, " ").trim().slice(0, 240);
          return { status: snapshot.session.status, updatedAt: snapshot.session.updatedAt, ...(clean ? { lastAssistantText: clean } : {}) };
        } catch { return undefined; }
      },
      reopen: id => reopenMission(gateway, id, options.threads),
      findings: id => {
        const db = new osecDB(options.dbPath);
        try { return toShareSafeFindings(db.getFindings(id).slice(0, 200).map(findingFromRow)); } finally { db.close(); }
      },
      suggestions: id => {
        const db = new osecDB(options.dbPath);
        try {
          return db.getFindings(id).slice(0, 200).flatMap(row => {
            const annotation = db.getFindingReviewFields(row.id).reviewAnnotation;
            return annotation?.suggestion ? [{ id: row.id, title: row.title, severity: row.severity, path: annotation.path, startLine: annotation.startLine, ...(annotation.endLine ? { endLine: annotation.endLine } : {}), suggestion: annotation.suggestion }] : [];
          });
        } finally { db.close(); }
      },
    }, scheduler: true, redteam: { create: deps => new SentinelRedteam({ ...deps, root: options.workspace ?? process.cwd(), jobs: consoleJobs, ...(options.stateDir ? { stateDir: options.stateDir } : {}) }) } });
    return { remoteProviderRelays, skills, gateway, engagements, operator, workflows: workflow, engine, github, sentinels, dispose };
  } catch (cause) { await dispose().catch(() => {}); throw cause; }
}
