import { resolveRulePaths } from "../scan-rules.js";
import { createServer, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { URL } from "node:url";
import { enginesConfigOption } from "./shared-options.js";
import { Option, type Command } from "commander";
import chalk from "chalk";
import { z } from "zod";
import { BackendRequestIdSchema, BackendDescriptorSchema } from "@0/engine/shared";
import { exportReport, runStartupImport, isReportExportFormat, modelTransportStats } from "@0/engine";
import { ConsoleGateway } from "../web/console-gateway.js";
import { closeSharedDbs } from "../web/shared-db.js";
import { WebOperatorServices } from "../web/operator-services.js";
import { WebWorkflowService } from "../web/workflows.js";
import type { WebSentinelService } from "../web/sentinels.js";
import { GitHubPublicationAuth } from "../web/github-auth.js";
import { findDashboardInstance } from "../web/dashboard-instance.js";
import { startManagedHostReconnect } from "../web/managed-host-reconnect.js";
import { LocalProviderSessions, LocalProviderSessionError } from "../web/local-provider-sessions.js";
import { handleRemoteProviderRelayRequest } from "../web/remote-provider-relay.js";
import { BackendConnectionRegistry, backendBearerFromEnv, createBackendHandshake, handleBackendConnectionRequest } from "../web/backend-connections.js";
import { WorkflowEngineService } from "../workflow-engine-service.js";
import { retainedScanSnapshot } from "../web/report-artifacts.js";
import { configureSharedFindings, findingsServiceFor, localFindingsServiceFor, refreshSharedFindings, sharedFindings } from "../web/findings-service.js";
import { FindingsRecordSync } from "../web/findings-record-sync.js";
import { haRecordCopyPath } from "../ha-finding-edits.js";
import { openSharedDb } from "../web/shared-db.js";
import { WorkerPublisher, configureSharedWorkers } from "../web/shared-workers.js";
import { retainedFindingsAcrossDatabases } from "../web/findings-export.js";
import { handleFindingImpactOnRecord, handleFindingImpactRequest } from "../web/finding-impact.js";
import { FindingsAccessError, FindingsAccessTokenStore, handleFindingsAccessTokenRequest } from "../web/findings-access-tokens.js";
import { ServiceAccountStore, type ServiceAccountPolicy } from "../web/service-accounts.js";
import { handleServiceAccountAdminRequest, handleServiceAccountApiRequest } from "../web/service-account-routes.js";
import { FindingsReadApi, handleFindingsReadRequest } from "../web/findings-read-api.js";
import { handleFindingsIngest } from "../web/findings-ingest.js";
import { handleFindingsApiDelete, handleFindingsDeleteRequest, parseFindingsDeletePath, pruneFindingsServer } from "../web/findings-delete.js";
import { RETENTION_INTERVAL_MS, findingsRetentionDays, retentionCutoff } from "../findings-server-bridge.js";
import { configureOutboundWebhooks, DeliveryLog, OutboundWebhookDispatcher, OutboundWebhookStore } from "../web/outbound-webhooks.js";
import { engagementMarkdown } from "../web/engagement-report.js";
import { createWorkspaceServices } from "../web/workspace-services.js";
import { findTeamConfigPath, handleTeamSetupRequest, TeamSetupService } from "../web/team-setup.js";
import { TeamAuth, TeamAuthError } from "../web/team-auth.js";
import { CollaborationService } from "../web/collaboration.js";
import { scopeFilterFor, scopedRouteDenied } from "../web/findings-scope.js";
import { SCIM_BASE, handleScimRequest, useSharedScimCounters } from "../web/scim-routes.js";
import { authorizeTeamApi, handleTeamRequest, assertTeamConsoleMutation } from "../web/team-web.js";
import { isTeamSsoRoute } from "../web/team-sso-routes.js";
import { handleTeamPresenceStream } from "../web/team-presence-stream.js";
import { homeStateDir, parseScannerList, VERSION } from "@0/engine/shared";
import { getSettings } from "../state/settings-store.js";
import { UpdateManager } from "../web/update-manager.js";
import { restartCommand, spawnRestart } from "../web/self-restart.js";
import { assertLocalEngineAvailable, discoverLocalEngine, registerLocalEngine } from "../local-engine.js";
import { loadManagedWorker, validateWorkerOptions, type WorkerDeployResult } from "../worker-deploy.js";
import { discoverSshHosts } from "../worker-hosts.js";
import { WebRequestError, errorStatusCode, isServiceUnavailable, SERVICE_UNAVAILABLE_MESSAGE, authorizeWebRequest, json, text, sendFile, readJson, readForm, requireControlToken, isLoopbackDashboardHost } from "../web/dashboard-http.js";
import { resolveDashboardAssetDir, resolveAssetPath } from "../web/dashboard-assets.js";
import { resolveCliEntrypoint } from "../web/dashboard-daemon.js";
import { handleWebConsoleApiRequest, handleApiRequest } from "../web/dashboard-api.js";
import { frameProtectionHeaders } from "../web/self-edit-preview.js";
import { isAnonymousApiExemption, isBrowserOnlyRoute, privilegedRouteDenial } from "../web/privileged-routes.js";
import { audit, auditActor, auditDenial, configureAudit, currentAuditDbPath, setAuditSinkStatus, setSiemHealth } from "../web/audit.js";
import { changeFeed, newReplicaId, openHaFindingsRecord, openHaRuntime, openHaSessionStore, replicaLiveness, type HaFindingsRecordHandle, type HaRuntimeHandle } from "../ha-bridge.js";
import { ChangeNotifier, notifyingFindingsRecord, notifyingSentinelStore, receiveChanges } from "../web/change-fanout.js";
import { ThreadReplicator } from "../web/thread-replication.js";
import { ThreadRouter, parseReplicaUrl } from "../web/thread-routing.js";
import { startAuditPush } from "../audit-push.js";
import { startSiemPushFromEnv } from "../siem-push.js";
import { ServerModeGuard, handleHealth, isHealthRequest, isWildcardHost, resolveAccessSecret, splitList, validateAccessToken, type ServerPhase, type ServerRequestContext } from "../web/server-mode.js";
import { hostname } from "node:os";
import { listAudit, resolveOsecDbPath, SqliteTeamUserStore, FileWebhookSecretBackend, type AuditSink } from "@0/engine/storage";
import { GITHUB_WEBHOOK_PATH, GitHubWebhookReceiver, githubWebhookSecrets } from "../web/github-webhook.js";
import { SignedWebhookReceiver, SignedWebhookSecrets, signedWebhookTriggerId } from "../web/signed-webhook.js";

type DashboardOptions = {
  dbPath?: string;
  port?: string;
  host?: string;
  assetDir?: string;
  devUrl?: string;
  readyJson?: boolean;
  headless?: boolean;
  enginesConfig?: string;
  teamConfig?: string;
  engineTokenEnv?: string;
  engineWorkspace?: string;
  engineAllowApply?: boolean;
  engineTimeCap?: string;
  engineCostCap?: string;
  engineScanners?: string;
  engineRules?: string[];
  serverMode?: boolean;
  allowedHost?: string[];
  trustedProxy?: string[];
  publicUrl?: string;
  accessTokenEnv?: string;
  shutdownTimeout?: string;
  // Commander 12 maps `--no-open` to `opts.open = false` (not `opts.noOpen = true`).
  // See: https://github.com/tj/commander.js/blob/master/Readme.md#other-option-types-negatable-boolean-and-booleanvalue
  open?: boolean;
  /** Internal (`redteam serve`, `redteam setup`): the console page to open or print instead of /redteam. */
  openPath?: string;
};


function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(cmd, args, () => {});
}

const STATIC_ASSET_EXTENSION = /^\.(?:js|mjs|cjs|css|map|json|txt|xml|html?|wasm|webmanifest|png|jpe?g|gif|svg|ico|webp|avif|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|pdf|zip|gz|md|passwd)$/i;
export function registerDashboardCommand(program: Command): void {
  const web = program
    .command("web")
    .description("Run the local browser console and operations workspace")
    .option("--db-path <path>", "Path to SQLite database")
    .option("--port <port>", "Port to bind; 0 chooses a free loopback port", "48123")
    .option("--host <host>", "Loopback host to bind (127.0.0.0/8 or ::1)", "127.0.0.1")
    .option("--asset-dir <path>", "Path to the built web app")
    .option("--dev-url <url>", "Loopback Vite server for authenticated frontend hot reload")
    .option("--team-config <path>", "Enable workspace accounts, roles, and shared conversation controls")
    .option("--engine-token-env <name>", "Environment variable holding the engine bearer credential (32–4096 characters)")
    .option("--engine-workspace <path>", "Engine-owned authorized workspace for persistent workflow calls")
    .option("--engine-allow-apply", "Admit explicitly approved patch application in persistent workflow calls")
    .option("--engine-time-cap <ms>", "Server workflow deadline ceiling (default 600000 ms)")
    .option("--engine-rules <paths...>", "Operator-managed Semgrep or OpenGrep rule files or folders for engine-owned reviews")
    .option("--engine-scanners <ids>", "Static scanners callers may explicitly select for engine-owned reviews, comma-separated (default foxguard)")
    .option("--engine-cost-cap <usd>", "Server workflow estimated cost ceiling (default $5)")
    .option("--server-mode", "Serve the console to a network behind a TLS proxy: requires sign-in, an allowed-host list and a single node (off by default)")
    .option("--allowed-host <host...>", "Server mode: accepted Host header names (default: only the bind host); also ZERO_ALLOWED_HOSTS")
    .option("--trusted-proxy <cidr...>", "Server mode: proxy addresses or CIDRs whose X-Forwarded-* headers are trusted; also ZERO_TRUSTED_PROXY")
    .option("--public-url <url>", "Server mode: the public https URL of this console (sign-in cookies, single sign-on); also ZERO_PUBLIC_URL")
    .option("--access-token-env <name>", "Server mode: environment variable holding the access token (32+ characters); default ZERO_ACCESS_TOKEN, else one is generated")
    .option("--shutdown-timeout <seconds>", "Server mode: seconds to finish in-flight requests on SIGTERM (default 20)")
    .option("--ready-json", "Emit the bound console URL as machine-readable JSON")
    .option("--no-open", "Do not auto-open a browser")
    .option("--headless", "Serve the API only: no browser, and no web app files needed (use with `0security threads`)")
    .addOption(new Option("--open-path <path>", "Console page to open or print instead of /redteam (used by `redteam serve` and `redteam setup`)").hideHelp())
    .action(async (opts: DashboardOptions) => {
      if (opts.headless) opts.open = false;
      const page = opts.openPath ?? "/redteam";
      if (!page.startsWith("/") || page.startsWith("//") || /[\s\\]/.test(page)) throw new Error("--open-path must be a path on the console, starting with /.");
      const serverMode = opts.serverMode === true || process.env.ZERO_SERVER_MODE === "1";
      const host = opts.host?.trim() || "127.0.0.1";
      const port = parseInt(opts.port ?? "48123", 10);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${opts.port ?? "48123"}`);
      }
      if (!serverMode && !isLoopbackDashboardHost(host)) {
        throw new Error(
          "The console only binds loopback addresses (127.0.0.0/8 or ::1). Use an SSH tunnel or an authenticated reverse proxy bound to local loopback for remote access, or run a single-node server with --server-mode (see the Docker page).",
        );
      }
      if (serverMode && opts.devUrl) throw new Error("--server-mode cannot be combined with --dev-url.");
      const shutdownSeconds = opts.shutdownTimeout === undefined ? 20 : Number(opts.shutdownTimeout);
      if (!Number.isFinite(shutdownSeconds) || shutdownSeconds < 1 || shutdownSeconds > 600) throw new Error("--shutdown-timeout must be between 1 and 600 seconds.");
      const allowedHosts = splitList(opts.allowedHost, process.env.ZERO_ALLOWED_HOSTS);
      if (serverMode && allowedHosts.length === 0 && !isWildcardHost(host)) allowedHosts.push(host.replace(/^\[|\]$/g, "").toLowerCase());
      const trustedProxies = splitList(opts.trustedProxy, process.env.ZERO_TRUSTED_PROXY);
      const publicUrl = opts.publicUrl ?? process.env.ZERO_PUBLIC_URL;
      // A server-mode wildcard bind is reached locally (engine discovery, URL base) through loopback.
      const originHost = serverMode && !isLoopbackDashboardHost(host) ? "127.0.0.1" : host;
      let origin = `http://${originHost.includes(":") ? `[${originHost}]` : originHost}:${port}`;
      let devUrl: URL | undefined;
      if (opts.devUrl) {
        devUrl = new URL(opts.devUrl);
        const devHost = devUrl.hostname.replace(/^\[|\]$/g, "");
        if (devUrl.protocol !== "http:" || devUrl.username || devUrl.password || !isLoopbackDashboardHost(devHost)) {
          throw new Error("The frontend development server must use an HTTP loopback URL without credentials.");
        }
      }


      const plainStart = !serverMode && port !== 0 && !opts.dbPath && !opts.assetDir && !opts.devUrl && !opts.enginesConfig && !opts.engineTokenEnv && !opts.engineWorkspace && !opts.engineAllowApply && !opts.engineTimeCap && !opts.engineCostCap && !opts.engineScanners && !opts.engineRules;
      let runningOrigin: string | null = null;
      if (plainStart) {
        if (await findDashboardInstance(origin)) runningOrigin = origin;
        else {
          // A live engine that owns the database on another port (a dev server, `--port 0`) is attached to, never raced with a second start.
          let ownerOrigin: string | null = null;
          try { const owner = discoverLocalEngine(); ownerOrigin = owner ? new URL(owner.url).origin : null; } catch { /* unreadable descriptor: fall through to the normal start and its error */ }
          if (ownerOrigin && await findDashboardInstance(ownerOrigin)) runningOrigin = ownerOrigin;
        }
      }
      if (runningOrigin) {
        console.log(chalk.gray(`  0 is already running: ${runningOrigin}`));
        if (opts.readyJson) console.log(`ZERO_DASHBOARD_READY ${JSON.stringify({ url: runningOrigin })}`);
        if (opts.openPath) console.log(`  ${runningOrigin}${page}`);
        if (opts.open !== false) openBrowser(`${runningOrigin}${page}`);
        return;
      }

      const engineBearer = backendBearerFromEnv(opts.engineTokenEnv);
      const explicitTeamConfig = opts.teamConfig ?? process.env.ZERO_TEAM_CONFIG;
      const teamConfigPath = findTeamConfigPath({ workspacePath: opts.engineWorkspace ?? process.cwd(), explicitConfigPath: explicitTeamConfig });
      if (!engineBearer && !teamConfigPath && [opts.engineWorkspace, opts.engineAllowApply, opts.engineTimeCap, opts.engineCostCap, opts.engineScanners, opts.engineRules].some(value => value !== undefined && value !== false)) throw new Error("Engine admission options require --engine-token-env or --team-config.");
      const timeCapMs = opts.engineTimeCap === undefined ? 600_000 : Number(opts.engineTimeCap);
      const sourceReviewRules = opts.engineRules?.length ? resolveRulePaths(opts.engineRules) : undefined;
      const sourceReviewScanners = opts.engineScanners === undefined ? undefined : parseScannerList([opts.engineScanners]);
      const costCapUsd = opts.engineCostCap === undefined ? 5 : Number(opts.engineCostCap);
      if (!Number.isInteger(timeCapMs) || timeCapMs < 1 || timeCapMs > 86_400_000 || !Number.isFinite(costCapUsd) || costCapUsd <= 0 || costCapUsd > 1000) throw new Error("Engine limits must be positive, with time at most 86400000 ms and cost at most $1000.");
      const controlToken = randomUUID();
      const publicOrigin = serverMode && publicUrl ? new URL(publicUrl).origin : origin;
      // Sessions live in memory on one server. With a shared database they live there, so any replica can read them.
      // One id per process: the runtime renews a lease under it and the shared stores stamp it on the work this replica starts.
      const replicaId = newReplicaId();
      const haSessions = serverMode ? await openHaSessionStore(process.env, { replicaId }) : null;
      let teamAuth = new TeamAuth({ configPath: teamConfigPath, origin: publicOrigin, ...(haSessions ? { sessions: haSessions.store, state: haSessions.state, counters: haSessions.counters } : {}) });
      if (haSessions) teamAuth.sessionStoreFactory = () => ({ sessions: haSessions.store, state: haSessions.state, counters: haSessions.counters });
      if (haSessions) useSharedScimCounters(teamAuth, haSessions.counters);
      let serverGuard: ServerModeGuard | undefined;
      let generatedAccess: { path?: string; token: string } | undefined;
      if (serverMode) {
        const configured = validateAccessToken(process.env[opts.accessTokenEnv ?? "ZERO_ACCESS_TOKEN"], opts.accessTokenEnv ?? "ZERO_ACCESS_TOKEN");
        if (opts.accessTokenEnv && !process.env[opts.accessTokenEnv]) throw new Error(`--access-token-env ${opts.accessTokenEnv} is not set.`);
        // Team accounts are the credential when configured; otherwise a strong shared access token.
        let accessToken: string | undefined;
        if (!teamAuth.enabled) {
          const secret = resolveAccessSecret({ configured, stateDir: homeStateDir() });
          accessToken = secret.token;
          if (secret.generated) generatedAccess = secret;
        } else if (configured) console.error(chalk.yellow("  Team sign-in is configured, so the access token is ignored."));
        serverGuard = new ServerModeGuard({ allowedHosts, trustedProxies, publicUrl, accessToken, ...(haSessions ? { sessions: haSessions.accessStore, counters: haSessions.counters } : {}) });
      }
      // The GitHub webhook receiver exists only in server mode; without it the route is not mounted at all.
      // Secrets live in the shared database when one is named, so a secret rotated on one replica verifies on every other.
      let webhookSentinels: () => WebSentinelService | undefined = () => undefined;
      const webhookSecrets = haSessions ? haSessions.webhookSecrets : new FileWebhookSecretBackend(homeStateDir());
      const webhook = serverMode ? new GitHubWebhookReceiver({
        secrets: githubWebhookSecrets(webhookSecrets), ...(haSessions ? { deliveries: haSessions.webhookDeliveries, rates: haSessions.counters } : {}),
        dispatcher: () => { const service = webhookSentinels(); return service ? { targets: (repo, base) => service.webhookTargets(repo, base), check: id => service.checkTrigger(id), eventTargets: event => service.webhookEventTargets(event), deliver: (id, event) => service.deliverWebhookEvent(id, event) } : undefined; },
      }) : undefined;
      const signedWebhookSecrets = serverMode ? new SignedWebhookSecrets(webhookSecrets) : undefined;
      const signedWebhook = signedWebhookSecrets ? new SignedWebhookReceiver({ secrets: signedWebhookSecrets, ...(haSessions ? { deliveries: haSessions.webhookDeliveries, rates: haSessions.counters } : {}), dispatcher: () => { const service = webhookSentinels(); return service ? { deliver: (id, input) => service.deliverSignedWebhook(id, input) } : undefined; } }) : undefined;
      const webhookConsole = webhook ? { receiver: webhook, ...(signedWebhookSecrets ? { signed: { secrets: signedWebhookSecrets, isWebhookTrigger: async (id: string) => await webhookSentinels()?.isWebhookTrigger(id) ?? false, ...(publicUrl ? { baseUrl: publicUrl.toString() } : {}) } } : {}), ...(publicUrl ? { payloadUrl: new URL(GITHUB_WEBHOOK_PATH, publicUrl).toString() } : {}) } : undefined;
      let phase: ServerPhase = "starting";
      let dbProbe = { at: 0, ok: false };
      // The shared database, when one is named. Ready means this replica's own database and the shared one both answer.
      let haHealthy: () => boolean = () => true;
      const dbOk = () => {
        if (!haHealthy()) return false;
        if (Date.now() - dbProbe.at < 5_000) return dbProbe.ok;
        let ok = true; try { listAudit({ limit: 1 }, { dbPath: opts.dbPath ?? undefined }); } catch { ok = false; }
        dbProbe = { at: Date.now(), ok }; return ok;
      };
      let teamDirectory = teamAuth.enabled ? join(homeStateDir(), "teams", createHash("sha256").update(teamAuth.workspaceId!).digest("hex")) : undefined;
      if (teamDirectory) { mkdirSync(teamDirectory, { recursive: true, mode: 0o700 }); if (!explicitTeamConfig) opts.dbPath = join(teamDirectory, "data.db"); else opts.dbPath ??= join(teamDirectory, "data.db"); }
      let collaboration = teamAuth.enabled ? new CollaborationService({ workspaceId: teamAuth.workspaceId!, ...(haSessions ? { store: haSessions.collaboration(teamAuth.workspaceId!) } : { stateDir: join(teamDirectory!, "collaboration") }), resolveSession: sessionId => teamAuth.resolveSessionId(sessionId) }) : undefined;
      // Never recover another live host's database while opening a second UI.
      assertLocalEngineAvailable(opts.dbPath);
      configureAudit(haSessions ? haSessions.audit : opts.dbPath);
      // Outbound webhooks: nothing is sent until the owner adds a subscription under Settings > Notifications > Webhooks.
      configureOutboundWebhooks(new OutboundWebhookDispatcher(new OutboundWebhookStore(homeStateDir()), new DeliveryLog(homeStateDir()), { warn: line => console.error(chalk.yellow(`  ${line}`)) }));
      // Team accounts live in the server database (or the shared HA database). Users in the team file are imported once; the database wins afterwards.
      if (teamAuth.enabled) {
        const accounts = haSessions
          ? await teamAuth.attachStore(haSessions.teamUsers, haSessions.scim)
          : await teamAuth.attachStore(new SqliteTeamUserStore(opts.dbPath));
        if (accounts.imported > 0) console.error(chalk.dim(`  Imported ${accounts.imported} team account${accounts.imported === 1 ? "" : "s"} from the team file into the server database.`));
      }
      // Optional SIEM push (ZERO_AUDIT_SINK_URL, environment only). A refused setting stops the start: a feed the operator thinks is on must not be silently off.
      // The push is paid (siem-push). Without a license the server still starts, the local audit log keeps working and the operator is told once why nothing is sent.
      // With a shared database the audit log is shared too: only the leader sends it, and the place it reached is kept
      // in the database, so a new leader continues there instead of sending everything again or skipping events.
      let ha: HaRuntimeHandle | null = null;
      const leads = () => ha !== null && ha.isLeader();
      const sharedCursor = (name: string) => ({ load: () => haSessions!.cursors.load(name), save: (id: number) => haSessions!.cursors.save(name, id) });
      let auditSink: AuditSink | null = null;
      if (serverMode) {
        try {
          auditSink = startAuditPush({ getDbPath: currentAuditDbPath, version: VERSION, host: hostname(), warn: line => console.error(chalk.yellow(line)), ...(haSessions ? { shared: { store: haSessions.audit, mayRun: leads, cursor: sharedCursor("audit-sink") } } : {}) });
        } catch (error) {
          console.error(`0: ${error instanceof Error ? error.message : "invalid audit sink setting"}`);
          process.exit(1);
        }
        if (auditSink) { setAuditSinkStatus(() => auditSink!.status()); console.log(chalk.gray(`  Audit sink: sending the audit log to ${auditSink.status().label}`)); }
      }
      // Durable SIEM push (ZERO_SIEM_CONFIG, environment only; paid: siem-push). Same rules: a refused config stops the
      // start, a missing license does not (the operator is told once and the server runs without the push).
      let siemPush: ReturnType<typeof startSiemPushFromEnv> = null;
      if (serverMode) {
        try {
          // The queue stays in this replica's own database; with a shared audit log the events are read from there.
          siemPush = startSiemPushFromEnv({ getDbPath: haSessions ? () => opts.dbPath : currentAuditDbPath, version: VERSION, host: hostname(), warn: line => console.error(chalk.yellow(line)), ...(haSessions ? { shared: { store: haSessions.audit, handover: { mayRun: leads, ...sharedCursor("siem-push") } } } : {}) });
        } catch (error) {
          console.error(`0: ${error instanceof Error ? error.message : "invalid SIEM config"}`);
          process.exit(1);
        }
        if (siemPush) { const push = siemPush; setSiemHealth(() => push.health()); console.log(chalk.gray(`  SIEM push: ${push.health().sinks.map(sink => `${sink.name} (${sink.type}, ${sink.label})`).join(", ")}`)); }
      }
      // Shared database (ZERO_HA_DATABASE_URL, environment only). A named database that cannot be used stops the start:
      // falling back to a different database would hide data from the other replicas.
      let haFindings: HaFindingsRecordHandle | null = null;
      let changes: ChangeNotifier | undefined;
      // Threads: one replica owns each live Thread through a lease; another takes it over when the owner stops.
      let threadReplicator: ThreadReplicator | undefined;
      let workerPublisher: WorkerPublisher | undefined;
      let threadRouter: ThreadRouter | undefined;
      if (serverMode) {
        try {
          ha = await openHaRuntime(process.env, {
            instanceId: replicaId,
            onLeaderChange: leader => console.log(chalk.gray(`  Scheduler role: ${leader ? "this replica leads" : "another replica leads"}`)),
            onError: error => console.error(chalk.dim(`  Shared database: ${error instanceof Error ? error.message : "error"}`)),
          });
          if (ha) {
            const runtime = ha;
            haHealthy = () => runtime.healthy();
            await ha.start();
            console.log(chalk.gray(`  Shared database: ${ha.label}, ${ha.isLeader() ? "this replica leads" : "another replica leads"}`));
            // Live updates across replicas: changes made here are announced on the shared database, and changes announced
            // by the others reach the browsers this replica serves. Polling stays the fallback.
            const feed = changeFeed(ha);
            changes = new ChangeNotifier(feed, () => collaboration);
            collaboration?.relayChanges((kind, id) => feed.publish({ kind, id }));
            receiveChanges(feed, { collaboration: () => collaboration, findings: () => sharedFindings() });
            if (haSessions) {
              const onThreadError = (error: unknown) => console.error(chalk.dim(`  Shared Threads: ${error instanceof Error ? error.message : "error"}`));
              const replicaUrl = parseReplicaUrl(process.env.ZERO_HA_REPLICA_URL);
              // Thread lists on the other replicas refresh when a Thread here opens, saves, moves or closes.
              const notifier = changes;
              threadReplicator = new ThreadReplicator({ store: haSessions.threads, owner: ha.instanceId, ownerUrl: replicaUrl, onError: onThreadError, announce: threadId => notifier.notify("conversation", threadId) });
              threadRouter = new ThreadRouter({ replicator: threadReplicator, secret: await haSessions.threads.sharedSecret("thread-forward"), ...(replicaUrl ? { self: replicaUrl } : {}), onError: onThreadError });
              threadReplicator.start();
              // The queue panel lists every replica's workers: this one publishes its own every few seconds.
              const workerList = haSessions.workers;
              workerPublisher = new WorkerPublisher({
                store: workerList, replica: ha.instanceId,
                read: async () => ((await openSharedDb(opts.dbPath)).listWorkers?.(200) ?? []) as unknown as Array<Record<string, unknown>>,
                onError: error => console.error(chalk.dim(`  Shared workers: ${error instanceof Error ? error.message : "error"}`)),
              });
              workerPublisher.start();
              configureSharedWorkers(workerList);
              console.log(chalk.gray(`  Shared Threads: replica ${ha.instanceId}, ${replicaUrl ? `forwarded to ${replicaUrl}` : "no ZERO_HA_REPLICA_URL, so requests for another replica's Thread get 421"}`));
            }
            // Findings: this replica publishes what its own databases record and reads every replica's from a local copy.
            haFindings = await openHaFindingsRecord(process.env);
            if (haFindings) {
              const sync = new FindingsRecordSync({
                store: changes ? notifyingFindingsRecord(haFindings.store, changes) : haFindings.store,
                copyPath: haRecordCopyPath(opts.dbPath),
                localPaths: () => localFindingsServiceFor(opts.dbPath).sources().sources.map(source => source.id),
                mainPath: localFindingsServiceFor(opts.dbPath).sharedPath,
                openLocal: async path => {
                  if (path === resolveOsecDbPath(opts.dbPath)) return { db: await openSharedDb(opts.dbPath), release: () => undefined };
                  const { osecDB } = await import("@0/engine/storage");
                  const db = new osecDB(path);
                  return { db, release: () => db.close() };
                },
                onError: error => console.error(chalk.dim(`  Shared findings: ${error instanceof Error ? error.message : "error"}`)),
              });
              await sync.sync();
              configureSharedFindings(sync);
              sync.start();
            }
          }
        } catch (error) {
          console.error(`0: ${error instanceof Error ? error.message : "invalid shared database setting"}`);
          process.exit(1);
        }
      }
      const imported = runStartupImport();
      if (imported && !imported.alreadyDone && (imported.migrated.length || imported.notMigrated.length)) process.stderr.write(`Imported ${imported.migrated.length} item(s) from your earlier setup; ${imported.notMigrated.length} could not be migrated. See the Extensions page.\n`);
      const capabilities = [...(process.env.ZERO_SOURCE_REVIEW_POLICY_FROM_CLIENT === "1" ? ["source-review-central-policy-bundle-v1"] : []), "sessions", "workflows", "schedules", "approvals", "events", "workspaces", "artifacts", "model-connections", "provider-relay", "provider-relay-azure-chat-sse-v1", "operator-services", "process-controls", "learning", "workflow-engine", "source-review-v1", "source-review-retry-v1", "source-review-coverage-v1", "source-review-hotspot-v1", "source-review-policy-hotspot-v1", "source-review-deadline-v1", "source-review-pr-v1", "source-review-partial-pr-v1", "source-review-committed-diff-v1", "source-review-remote-workspace-v1", "source-review-remote-revision-v1", "source-review-remote-multipass-v1", "source-review-remote-multipass-budget-v1", "source-review-remote-diff-v1", "source-review-remote-pr-deletions-v1", "source-review-remote-partial-pr-v1", "source-review-pinned-pr-deletions-v1", "source-review-remote-prepass-v1", "source-review-remote-scanners-v1", "source-review-engine-rules-v1", "source-review-pinned-prepass-v1", "source-review-scanner-leads-v1", "source-review-remote-files-v1", "source-review-context-v1", "source-review-known-v1", "source-review-policy-v1", "source-review-repo-context-v1", "source-review-recovery-v1", "source-review-remote-batches-v1", "source-review-model-free-planning-v1", "source-review-batch-cap-v1", "source-review-batch-member-v1", "source-review-shared-batch-budget-v1", "source-review-engine-batch-policy-v1", "source-review-engine-batch-report-policy-v1", "source-review-central-policy-match-v1", "source-review-remote-batch-files-v1", "source-review-remote-batch-diff-v1", "source-review-remote-batch-pr-deletions-v1", "source-review-remote-batch-partial-pr-v1", "source-review-remote-empty-pr-plan-v1", "source-review-remote-batch-triage-v1", "source-review-remote-batch-triage-prepass-v1", "source-review-remote-batch-triage-model-v1", "source-review-verify-advisory-v1", "source-review-verify-directory-v1", "source-review-verify-sole-source-v1", "source-review-verify-repository-path-v1", "source-review-verify-policy-v1", "source-review-fix-proposal-v1"];
      let localHandshake = createBackendHandshake(opts.dbPath, capabilities);
      let backends = new BackendConnectionRegistry({ configPath: opts.enginesConfig, localHandshake });
      // Keep model frames independent of long-lived browser event subscriptions.
      let modelBackends = new BackendConnectionRegistry({ configPath: opts.enginesConfig, localHandshake });
      const modelRegistry = {
        handshake: (id: string) => { modelBackends.reload(); return modelBackends.handshake(id); },
        request: (...args: Parameters<BackendConnectionRegistry["request"]>) => { modelBackends.reload(); return modelBackends.request(...args); },
      };
      let localProviderSessions = new LocalProviderSessions({ registry: modelRegistry });
      const hostRepairs = new Map<string, Promise<unknown>>();
      const hostRepairAbort = new AbortController();
      const repairManagedHost = (backendId: string, signal?: AbortSignal): Promise<unknown> => {
        const pending = hostRepairs.get(backendId); if (pending) return pending;
        const compiled = import.meta.url.startsWith("file:///$bunfs/") || import.meta.url.startsWith("/$bunfs/");
        const args = [...(compiled ? [] : [resolveCliEntrypoint()]), "worker", "repair", backendId];
        const task = new Promise<unknown>((resolveRepair, reject) => {
          execFile(process.execPath, args, { timeout: 75_000, maxBuffer: 65_536, signal: signal ? AbortSignal.any([signal, hostRepairAbort.signal]) : hostRepairAbort.signal }, (error, stdout) => {
            if (error) { reject(new WebRequestError("This host could not reconnect. Check its SSH connection and managed engine installation.", 409)); return; }
            try { resolveRepair(JSON.parse(stdout)); } catch { reject(new WebRequestError("Host reconnect returned an invalid result.", 502)); }
          });
        }).finally(() => { hostRepairs.delete(backendId); });
        hostRepairs.set(backendId, task); return task;
      };
      let stopHostReconnect: (() => void) | undefined;
      const watchManagedHosts = () => startManagedHostReconnect({ getRegistry: () => backends, repair: repairManagedHost, onRecovered: async id => { backends.reload(); await backends.handshake(id); } });
      // Keeps a long-running console current: background checks, the one-click update and its restart.
      let restartRequested: { version: string; supervised: boolean } | undefined;
      let requestShutdown: (() => void) | undefined;
      let runningThreads = () => 0;
      let boundPort = port;
      const updates = new UpdateManager({
        current: VERSION, serverMode, threadCount: () => runningThreads(), policy: () => getSettings().updatePolicy,
        restart: info => { restartRequested = info; requestShutdown?.(); },
      });
      let engine: WorkflowEngineService | undefined;
      let startupGateway: ConsoleGateway | undefined;
      let startupOperator: WebOperatorServices | undefined;
      let startupWorkflows: WebWorkflowService | undefined;
      let startupGitHub: GitHubPublicationAuth | undefined;
      let startupSentinels: WebSentinelService | undefined;
      let startupAssetCleanup: (() => void) | undefined;
      try {
        // Without a browser to serve (--headless or --no-open) the console works from the API alone, so missing dashboard assets are not fatal.
        let assetDir: string | undefined; let cleanupAssetDir: (() => void) | undefined;
        try { ({ path: assetDir, cleanup: cleanupAssetDir } = resolveDashboardAssetDir(import.meta.url, opts.assetDir)); }
        catch (error) {
          if (opts.open !== false || serverMode || opts.devUrl) throw error;
          console.log(chalk.gray("  Dashboard assets not found: serving the API only."));
        }
        startupAssetCleanup = cleanupAssetDir;
        // Sentinel writes on this replica are announced to the others, so their Sentinel pages refresh.
        const sharedSentinels = haSessions && changes ? notifyingSentinelStore(haSessions.sentinels, changes) : undefined;
        const buildServices = (auth: TeamAuth, dbPath = opts.dbPath, stateDir = teamDirectory, relayEpoch = localHandshake.serverInstanceId) => createWorkspaceServices({ ...(threadReplicator ? { threads: threadReplicator } : {}), ...(ha ? { mayPollSentinels: () => ha!.isLeader() } : {}), ...(haSessions ? { stores: { sentinels: sharedSentinels ?? haSessions.sentinels, workflows: haSessions.workflows, engagements: haSessions.engagements } } : {}), ...(ha ? { lease: replicaLiveness(ha) } : {}), updates, relayEpoch, auth, dbPath, stateDir, workspace: opts.engineWorkspace, allowApply: opts.engineAllowApply, controlToken, engineBearer, timeCapMs, costCapUsd, sourceReviewScanners, sourceReviewRules });
        let services = await buildServices(teamAuth);
        stopHostReconnect = watchManagedHosts();
        let { skills, gateway: consoleGateway, engagements, operator, workflows, github, sentinels } = services;
        engine = services.engine;
        webhookSentinels = () => sentinels;
        // Opt-in: close resumed-but-never-used chats after this many idle ms (>= 1000).
        const reapIdleMs = Number(process.env["ZERO_REAP_IDLE_RESUMED_MS"]);
        if (Number.isFinite(reapIdleMs) && reapIdleMs >= 1_000) {
          setInterval(() => { void consoleGateway.reapIdleResumed(reapIdleMs).catch(() => undefined); }, Math.min(60_000, Math.floor(reapIdleMs / 2))).unref();
        }
        // Findings server retention (ZERO_FINDINGS_RETENTION_DAYS, env only): hourly, removes ingested findings not seen for that many days.
        const findingsRetention = findingsRetentionDays();
        if (findingsRetention !== undefined) {
          const pruneFindings = () => {
            // With replicas only the leader prunes, on the shared record.
            if (ha && !ha.isLeader()) return;
            void pruneFindingsServer(opts.dbPath, findingsRetention, retentionCutoff(findingsRetention))
              .catch(error => console.error(chalk.yellow(`  Findings retention job failed: ${error instanceof Error ? error.message : String(error)}`)));
          };
          pruneFindings();
          setInterval(pruneFindings, RETENTION_INTERVAL_MS).unref();
        }
        runningThreads = () => consoleGateway.activeThreadCount() + (workflows.hasActiveWork() ? 1 : 0);
        startupGateway = consoleGateway; startupOperator = operator; startupWorkflows = workflows; startupGitHub = github; startupSentinels = sentinels;
        // One server answers the findings API from its main database; with replicas, from the copy of every main database.
        let findingsAccess = new FindingsAccessTokenStore({ workspaceId: teamAuth.workspaceId ?? localHandshake.engineId, ...(haSessions ? { store: haSessions.findingsAccess(teamAuth.workspaceId ?? localHandshake.engineId) } : { stateDir: join(teamDirectory ?? homeStateDir(), "findings-api-access") }) });
        let findingsRead = new FindingsReadApi({ workspaceId: teamAuth.workspaceId ?? localHandshake.engineId, dbPath: sharedFindings()?.mainCopyPath ?? opts.dbPath });
        // Service accounts belong to a team workspace; without team sign-in there are none.
        let serviceAccounts = teamAuth.enabled && teamDirectory ? new ServiceAccountStore({ workspaceId: teamAuth.workspaceId!, stateDir: join(teamDirectory, "service-accounts") }) : undefined;
        const serviceAccountPolicy: ServiceAccountPolicy = { role: name => teamAuth.roleDefinition(name), teamNames: () => teamAuth.teamNames() };
        const activeResponses = new Set<ServerResponse>();
        let setupResponse: ServerResponse | undefined;
        const setup = new TeamSetupService({ workspacePath: opts.engineWorkspace ?? process.cwd(), configPath: teamConfigPath, origin: () => origin, currentAuth: () => teamAuth,
          activate: async prepared => {
            if (consoleGateway.hasActiveTurns() || workflows.hasActiveWork()) throw new TeamAuthError("Finish active work before creating a team workspace.", 409);
            const nextHandshake = createBackendHandshake(prepared.dbPath, capabilities);
            if (haSessions) useSharedScimCounters(prepared.auth, haSessions.counters);
            const next = await buildServices(prepared.auth, prepared.dbPath, prepared.stateDir, nextHandshake.serverInstanceId);
            let nextBackends: BackendConnectionRegistry | undefined;
            let nextUnregister: (() => void) | undefined;
            try {
              nextBackends = new BackendConnectionRegistry({ configPath: opts.enginesConfig, localHandshake: nextHandshake });
              const nextAccess = new FindingsAccessTokenStore({ workspaceId: prepared.workspaceId, ...(haSessions ? { store: haSessions.findingsAccess(prepared.workspaceId) } : { stateDir: join(prepared.stateDir, "findings-api-access") }) });
              const nextRead = new FindingsReadApi({ workspaceId: prepared.workspaceId, dbPath: sharedFindings()?.mainCopyPath ?? prepared.dbPath });
              const nextServiceAccounts = new ServiceAccountStore({ workspaceId: prepared.workspaceId, stateDir: join(prepared.stateDir, "service-accounts") });
              const nextCollaboration = new CollaborationService({ workspaceId: prepared.workspaceId, ...(haSessions ? { store: haSessions.collaboration(prepared.workspaceId) } : { stateDir: join(prepared.stateDir, "collaboration") }), resolveSession: sessionId => prepared.auth.resolveSessionId(sessionId) });
              nextUnregister = registerLocalEngine({ url: origin, token: controlToken, engineId: nextHandshake.engineId, serverInstanceId: nextHandshake.serverInstanceId!, pid: process.pid, workspace: opts.engineWorkspace ?? process.cwd() }, prepared.dbPath);
              if (consoleGateway.hasActiveTurns() || workflows.hasActiveWork()) throw new TeamAuthError("Finish active work before creating a team workspace.", 409);
              await services.dispose();
              for (const response of activeResponses) if (response !== setupResponse) response.end();
              stopHostReconnect?.();
              await localProviderSessions.dispose();
              modelBackends.dispose(); backends.dispose(); unregisterLocalEngine?.();
              services = next; teamAuth = prepared.auth; teamDirectory = prepared.stateDir; opts.dbPath = prepared.dbPath; configureAudit(haSessions ? haSessions.audit : opts.dbPath); collaboration = nextCollaboration; if (ha) { const feed = changeFeed(ha); collaboration.relayChanges((kind, id) => feed.publish({ kind, id })); } localHandshake = nextHandshake; backends = nextBackends; modelBackends = new BackendConnectionRegistry({ configPath: opts.enginesConfig, localHandshake: nextHandshake }); localProviderSessions = new LocalProviderSessions({ registry: modelRegistry }); unregisterLocalEngine = nextUnregister;
              ({ skills, gateway: consoleGateway, engagements, operator, workflows, github, sentinels } = next); engine = next.engine; findingsAccess = nextAccess; findingsRead = nextRead; serviceAccounts = nextServiceAccounts;
              startupGateway = consoleGateway; startupOperator = operator; startupWorkflows = workflows; startupGitHub = github; startupSentinels = sentinels;
              stopHostReconnect = watchManagedHosts();
            } catch (cause) { nextBackends?.dispose(); nextUnregister?.(); await next.dispose().catch(() => {}); throw cause; }
          },
        });

        const server = createServer(async (req, res) => {
          activeResponses.add(res); const releaseResponse = () => activeResponses.delete(res); res.once("close", releaseResponse); res.once("finish", releaseResponse);
          // Orchestrator probes carry arbitrary Host values and read nothing but a status word.
          if (serverGuard && isHealthRequest(req)) { handleHealth(req, res, { phase: () => phase, dbOk, model: modelTransportStats }); return; }
          let serverContext: ServerRequestContext | undefined;
          try { if (serverGuard) serverContext = serverGuard.authorize(req); else authorizeWebRequest(req, origin); }
          catch (error) {
            if (serverGuard) audit({ actor: "anonymous", action: "access.host_denied", subject: (req.url ?? "/").split("?")[0] ?? "/", outcome: "denied", detail: { reason: "host_or_origin", status: error instanceof WebRequestError ? error.statusCode : 403, method: req.method ?? "GET", client: req.socket.remoteAddress } });
            json(res, error instanceof WebRequestError ? error.statusCode : 403, { error: error instanceof Error ? error.message : "Invalid request origin." });
            return;
          }
          if (!serverGuard && isHealthRequest(req)) { handleHealth(req, res, { phase: () => phase, dbOk, model: modelTransportStats }); return; }
          let requestUrl = new URL(req.url ?? "/", origin);
          const requestId = BackendRequestIdSchema.safeParse(req.headers["x-0-request-id"]);
          res.setHeader("X-0-Request-ID", requestId.success ? requestId.data : randomUUID());

          try {
            // The one anonymous API path in server mode: GitHub cannot sign in, so it is authenticated by an HMAC of the raw
            // body inside the handler instead. It sits before the session gate and the control-token check and nothing else does.
            if (webhook && serverContext && isAnonymousApiExemption(requestUrl.pathname)) { await webhook.handle(req, res, serverContext.clientIp); return; }
            const signedTrigger = signedWebhook && serverContext ? signedWebhookTriggerId(requestUrl.pathname) : undefined;
            if (signedWebhook && serverContext && signedTrigger) { await signedWebhook.handle(req, res, serverContext.clientIp, signedTrigger); return; }
            // SCIM: an identity provider cannot sign in with a browser session, so it uses its own bearer token, checked in the handler.
            if (serverContext && (requestUrl.pathname === SCIM_BASE || requestUrl.pathname.startsWith(`${SCIM_BASE}/`))) { await handleScimRequest(req, res, requestUrl, { auth: teamAuth, revokeApiKeys: userId => findingsAccess.revokeCreatedBy(userId), clientIp: serverContext.clientIp, baseUrl: publicOrigin }); return; }
            if (serverGuard && serverContext) {
              if (await serverGuard.handleAccessRoute(req, res, requestUrl.pathname, serverContext, teamAuth, () => readJson(req, 16_384))) return;
              const hasBearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ");
              if (!(await serverGuard.isAuthenticated(req, teamAuth))) {
                const api = requestUrl.pathname.startsWith("/api/");
                const sso = isTeamSsoRoute(req.method, requestUrl.pathname);
                if (api && !sso && !hasBearer) { serverGuard.denyAnonymous(req, res, serverContext); return; }
                if (!api) {
                  if (req.method !== "GET" && req.method !== "HEAD") { serverGuard.denyAnonymous(req, res, serverContext); return; }
                  if (STATIC_ASSET_EXTENSION.test(extname(requestUrl.pathname)) || requestUrl.pathname.startsWith("/assets/")) { json(res, 401, { code: "access_required", error: "Sign in to use this console." }); return; }
                  await serverGuard.sendLoginPage(req, res, serverContext, teamAuth); return;
                }
              } else if (requestUrl.pathname.startsWith("/api/") && !hasBearer) {
                const refusal = serverGuard.csrfDenial(req, serverContext);
                if (refusal) { json(res, 403, { code: "csrf", error: refusal }); return; }
              }
            }
            if (requestUrl.pathname.startsWith("/api/")) {
              // A service-account key (CI) reaches only the red-team CI routes its role allows, never the browser or engine routes.
              if (await handleServiceAccountApiRequest(req, res, requestUrl, { store: serviceAccounts, policy: serviceAccountPolicy, dispatch: async principal => {
                if (setup.status().pending) throw new WebRequestError("Workspace setup is in progress. Try again shortly.", 503);
                const { handleRedteamRequest } = await import("../web/redteam-routes.js");
                return handleRedteamRequest(req, res, requestUrl, { root: opts.engineWorkspace ?? process.cwd(), dbPath: opts.dbPath, publicOrigin, stateDir: teamDirectory ?? homeStateDir(), actor: () => `service account ${principal.account.name}`, teams: () => principal.account.teams, teamNames: () => teamAuth.teamNames() });
              } })) return;
              const findingsCredential = await findingsAccess.authenticate(req, requestUrl);
              if (requestUrl.pathname === "/api/v1/findings" || requestUrl.pathname.startsWith("/api/v1/findings/")) {
                if (setup.status().pending) throw new WebRequestError("Workspace setup is in progress. Try again shortly.", 503);
                if (!findingsCredential) throw new FindingsAccessError("A findings API key is required in the Authorization header.", 401);
                // An admin:findings key deletes on the owner's rules; authenticate() let only that key reach these routes.
                const deleted = await handleFindingsApiDelete(req.method ?? "GET", requestUrl, findingsCredential, opts.dbPath);
                if (deleted) { json(res, deleted.status, deleted.data); return; }
                if (requestUrl.pathname === "/api/v1/findings/ingest") {
                  const ingested = await handleFindingsIngest(req, requestUrl, findingsCredential, opts.dbPath);
                  json(res, ingested.status, ingested.data); return;
                }
                await refreshSharedFindings();
                const reply = handleFindingsReadRequest(req, requestUrl, findingsRead);
                if (!reply) throw new FindingsAccessError("Findings API route was not found.", 404);
                json(res, reply.status, reply.data); return;
              }
              const ssoNavigation = isTeamSsoRoute(req.method, requestUrl.pathname);
              // A request another replica forwarded passed that replica's control-token check; sign-in is checked here again.
              if (!ssoNavigation && !threadRouter?.isForwarded(req) && !requireControlToken(req, res, controlToken, engineBearer)) return;
              const bearer = req.headers.authorization;
              const engineRequest = Boolean(engineBearer && typeof bearer === "string" && bearer.startsWith("Bearer ") && Buffer.byteLength(bearer.slice(7)) === Buffer.byteLength(engineBearer) && timingSafeEqual(Buffer.from(bearer.slice(7)), Buffer.from(engineBearer)));
              // Default-deny for the engine bearer on every mutating /api route (team setup/auth included) before any handler runs.
              if (engineRequest && isBrowserOnlyRoute(requestUrl.pathname, req.method ?? "GET")) { auditDenial(req, requestUrl.pathname, "browser_only", "engine"); json(res, 403, { code: "browser_only", error: "This action is only available from the browser console." }); return; }
              if (requestUrl.pathname === "/api/team/setup" || requestUrl.pathname === "/api/team/users") {
                if (requestUrl.pathname === "/api/team/setup" && req.method === "POST" && !setup.status().pending) setupResponse = res;
                try {
                  const reply = await handleTeamSetupRequest(req, requestUrl, setup, () => readJson(req));
                  if (reply) { for (const [name, value] of Object.entries(reply.headers ?? {})) res.setHeader(name, value); json(res, reply.status, reply.data); return; }
                } finally { if (setupResponse === res) setupResponse = undefined; }
              }
              if (setup.status().pending && requestUrl.pathname !== "/api/team/session") throw new WebRequestError("Workspace setup is in progress. Try again shortly.", 503);
              const serviceAccountReply = await handleServiceAccountAdminRequest(req, requestUrl, engineRequest ? null : await teamAuth.resolveSession(req), { store: serviceAccounts, policy: serviceAccountPolicy }, () => readJson(req, 16_384));
              if (serviceAccountReply) { json(res, serviceAccountReply.status, serviceAccountReply.data); return; }
              if (await handleTeamPresenceStream(req, res, requestUrl, teamAuth, collaboration)) return;
              const teamReply = await handleTeamRequest(req, requestUrl, teamAuth, collaboration, consoleGateway, () => readJson(req), async (kind, id) => {
                if (kind === "report") { await engagements.get(id); return; }
                const definition = await workflows.handle(`/api/console/workflow-definitions/${encodeURIComponent(id)}`, "GET", undefined, new URLSearchParams());
                if (!definition || definition.status !== 200) throw new WebRequestError("Workflow was not found.", 404);
              }, () => readForm(req));
              if (teamReply) {
                for (const [name, value] of Object.entries(teamReply.headers ?? {})) res.setHeader(name, value);
                if (teamReply.xml !== undefined) text(res, teamReply.status, teamReply.xml, "application/samlmetadata+xml; charset=utf-8");
                else if (teamReply.redirect) { res.writeHead(teamReply.status, { Location: teamReply.redirect, "Cache-Control": "no-store" }); res.end(); }
                else json(res, teamReply.status, teamReply.data);
                return;
              }
              const memberScope = engineRequest ? undefined : scopeFilterFor(await teamAuth.resolveSession(req));
              const enforceRouteAccess = async (pathname: string, method: string): Promise<boolean> => {
                if (!engineRequest) await authorizeTeamApi(teamAuth, req, pathname);
                const privilegedDenial = privilegedRouteDenial(pathname, method, { engineRequest, teamEnabled: teamAuth.enabled, role: (await teamAuth.resolveSession(req))?.role });
                if (privilegedDenial) { auditDenial(req, pathname, privilegedDenial.data.code, engineRequest ? "engine" : "browser"); json(res, privilegedDenial.status, privilegedDenial.data); return false; }
                if (memberScope && scopedRouteDenied(pathname)) { auditDenial(req, pathname, "scope_restricted", "browser"); json(res, 403, { code: "scope_restricted", error: "Your role is limited to some repositories and cannot use this route." }); return false; }
                return true;
              };
              if (!(await enforceRouteAccess(requestUrl.pathname, req.method ?? "GET"))) return;
              res.setHeader("X-0-Engine-ID", localHandshake.engineId);
              const expectedEngineId = req.headers["x-0-expected-engine-id"];
              if (expectedEngineId !== undefined && expectedEngineId !== localHandshake.engineId) throw new WebRequestError("Request belongs to a different engine identity.", 409);
              // A Thread another replica owns: forward the request there, or take the Thread over when its owner is gone.
              if (threadRouter && await threadRouter.route(req, res, requestUrl)) return;
              const findingsAccessReply = await handleFindingsAccessTokenRequest(req, requestUrl, teamAuth, findingsAccess, () => readJson(req));
              if (findingsAccessReply) { json(res, findingsAccessReply.status, findingsAccessReply.data); return; }
              const remoteSessionRoute = /^\/api\/console\/remote-sessions(?:\/([^/]+)\/(configuration|status))?$/.exec(requestUrl.pathname);
              if (remoteSessionRoute) {
                const ownerId = engineRequest ? "engine" : (await teamAuth.resolveSession(req))?.userId ?? "local";
                try {
                  if (remoteSessionRoute[1] && remoteSessionRoute[2] === "status" && req.method === "GET") {
                    const backendId = BackendDescriptorSchema.shape.id.parse(requestUrl.searchParams.get("backendId"));
                    json(res, 200, await localProviderSessions.status(backendId, decodeURIComponent(remoteSessionRoute[1]), ownerId));
                  } else if (!remoteSessionRoute[1] && req.method === "POST") {
                    const body = z.object({ backendId: z.string().min(1).max(128), configuration: z.unknown() }).strict().parse(await readJson(req));
                    json(res, 201, await localProviderSessions.create(body.backendId, body.configuration, ownerId));
                  } else if (remoteSessionRoute[1] && remoteSessionRoute[2] === "configuration" && req.method === "PATCH") {
                    const body = z.object({ backendId: z.string().min(1).max(128), runtime: z.unknown() }).strict().parse(await readJson(req));
                    json(res, 200, await localProviderSessions.configure(body.backendId, decodeURIComponent(remoteSessionRoute[1]), body.runtime, ownerId));
                  } else throw new WebRequestError("Method not allowed.", 405);
                } catch (error) {
                  if (error instanceof LocalProviderSessionError) { json(res, error.statusCode, { error: error.message }); return; }
                  throw error;
                }
                return;
              }
              if (requestUrl.pathname === "/api/console/provider-relays" || requestUrl.pathname.startsWith("/api/console/provider-relays/")) {
                if (!engineRequest) throw new WebRequestError("Provider relay transport requires an authenticated engine connection.", 403);
                if (await handleRemoteProviderRelayRequest(req, res, requestUrl, services.remoteProviderRelays, () => readJson(req))) return;
              }
              const backendRoute = await handleBackendConnectionRequest(req, res, requestUrl, backends, async (backendId, sessionId) => localProviderSessions.release(backendId, sessionId, engineRequest ? "engine" : (await teamAuth.resolveSession(req))?.userId ?? "local"));
              if (backendRoute.handled) { modelBackends.reload(); return; }
              if (backendRoute.localPath) {
                requestUrl = new URL(backendRoute.localPath, origin);
                if (!(await enforceRouteAccess(requestUrl.pathname, req.method ?? "GET"))) return;
              }
              const skillsRoute = requestUrl.pathname.match(/^\/api\/skills(?:\/(.*))?$/);
              if (skillsRoute) {
                const member = await teamAuth.resolveSession(req);
                const access = { allowHostEdits: !teamAuth.enabled || engineRequest || member?.role === "owner", canWrite: !teamAuth.enabled || engineRequest || member?.role !== "viewer" };
                const path = skillsRoute[1] ?? "";
                let decodedPath: string;
                try { decodedPath = decodeURIComponent(path); } catch { throw new WebRequestError("Invalid skill identifier.", 400); }
                const method = req.method ?? "GET";
                if (!path && method === "GET") json(res, 200, skills.list(access));
                else if (!path && method === "POST") json(res, 201, { skill: skills.create(await readJson(req)) });
                else if (path === "import" && method === "POST") json(res, 201, { skill: skills.import(await readJson(req, 12 * 1024 * 1024)) });
                else if (path === "mounts" && method === "POST") json(res, 201, { mount: skills.mount(await readJson(req)) });
                else if (path.startsWith("mounts/") && method === "DELETE") { skills.unmount(decodedPath.slice(7)); json(res, 200, { ok: true }); }
                else if (path.endsWith("/copy") && method === "POST") json(res, 201, { skill: skills.copy(decodedPath.slice(0, -5), await readJson(req), access) });
                else if (path.endsWith("/export") && method === "GET") {
                  const id = decodedPath.slice(0, -7); const bundle = skills.export(id);
                  res.setHeader("Content-Disposition", `attachment; filename="${bundle.name}.skill.json"`); json(res, 200, bundle);
                }
                else if (path && method === "GET") json(res, 200, { skill: skills.get(decodedPath, access) });
                else if (path && method === "DELETE") json(res, 200, skills.delete(decodedPath, access));
                else if (path && method === "PUT") json(res, 200, { skill: skills.update(decodedPath, await readJson(req), access) });
                else throw new WebRequestError("Method not allowed.", 405);
                return;
              }
              const engagementRoute = requestUrl.pathname.match(/^\/api\/engagements(?:\/([^/]+)(?:\/(report))?)?$/);
              if (engagementRoute) {
                const member = await teamAuth.resolveSession(req);
                const engagementActor = member ? { userId: member.userId, displayName: member.displayName } : undefined;
                const id = engagementRoute[1] ? decodeURIComponent(engagementRoute[1]) : undefined;
                if (engagementRoute[2]) {
                  if (req.method !== "GET") throw new WebRequestError("Use GET to read an engagement report.", 405);
                  const format = requestUrl.searchParams.get("format") ?? "json";
                  if (format !== "json" && format !== "markdown") throw new WebRequestError("Use json or markdown for an engagement report.", 400);
                  const report = await engagements.report(id!);
                  if (format === "json") { res.setHeader("Content-Disposition", `attachment; filename="engagement-${id}.json"`); json(res, 200, report); }
                  else { res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="engagement-${id}.md"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(engagementMarkdown(report)); }
                } else if (req.method === "GET") json(res, 200, id ? { engagement: await engagements.get(id) } : { engagements: await engagements.list() });
                else if (req.method === "POST" && !id) {
                  const engagement = await engagements.create(await readJson(req), engagementActor);
                  collaboration?.notifyChanged("report", engagement.id);
                  json(res, 201, { engagement });
                }
                else if (req.method === "PATCH" && id) {
                  const engagement = await engagements.update(id, await readJson(req), engagementActor);
                  collaboration?.notifyChanged("report", engagement.id);
                  json(res, 200, { engagement });
                }
                else throw new WebRequestError("Method not allowed.", 405);
                return;
              }
              if (requestUrl.pathname === "/api/workers/hosts") {
                if (req.method !== "GET") throw new WebRequestError("Method not allowed.", 405);
                json(res, 200, { hosts: discoverSshHosts() });
                return;
              }
              if (requestUrl.pathname === "/api/workers/managed") {
                if (req.method !== "GET") throw new WebRequestError("Method not allowed.", 405);
                const workers = backends.list().flatMap(backend => {
                  try { loadManagedWorker(backend.id); return [{ backendId: backend.id }]; } catch { return []; }
                });
                json(res, 200, { workers });
                return;
              }
              if (requestUrl.pathname === "/api/control/repair-worker") {
                if (req.method !== "POST") throw new WebRequestError("Use POST to reconnect a host.", 405);
                const body = z.object({ backendId: BackendDescriptorSchema.shape.id }).strict().parse(await readJson(req));
                const repaired = await repairManagedHost(body.backendId);
                backends.reload(); json(res, 200, repaired);
                return;
              }
              const workerStop = requestUrl.pathname.match(/^\/api\/workers\/([^/]+)\/stop$/);
              if (workerStop) {
                if (req.method !== "POST") throw new WebRequestError("Use POST to stop a worker.", 405);
                const backendId = BackendDescriptorSchema.shape.id.parse(decodeURIComponent(workerStop[1]!));
                const compiledBinary = import.meta.url.startsWith("file:///$bunfs/") || import.meta.url.startsWith("/$bunfs/");
                const args = [...(compiledBinary ? [] : [resolveCliEntrypoint()]), "worker", "stop", backendId];
                const result = await new Promise<unknown>((resolveStop, reject) => {
                  // foxguard: ignore[js/no-command-injection] process.execPath and the CLI entrypoint are trusted; backendId is schema-validated and execFile never invokes a shell.
                  execFile(process.execPath, args, { timeout: 60_000, maxBuffer: 65_536 }, (error, stdout, stderr) => { // foxguard: ignore[js/no-command-injection]
                    if (error) { reject(new WebRequestError(stderr.includes("no managed deployment metadata") ? "This connection has no managed deployment metadata. Stop its engine directly on the host." : "Worker could not be stopped safely. Check the host connection and managed engine PID.", 409)); return; }
                    try { resolveStop(JSON.parse(stdout)); } catch { reject(new WebRequestError("Worker stop returned an invalid result.", 502)); }
                  });
                });
                json(res, 200, result);
                return;
              }
              if (requestUrl.pathname === "/api/workers/deploy") {
                if (req.method !== "POST") throw new WebRequestError("Use POST to deploy a worker.", 405);
                const body = z.object({
                  ssh: z.string().trim().min(1).max(512).optional(),
                  lima: z.string().trim().min(1).max(128).optional(),
                  targetGit: z.string().trim().max(4096).optional(),
                  forwardProviderKey: z.boolean().optional(),
                  trustNewHost: z.boolean().optional(),
                  enginePort: z.number().int().min(1).max(65535).optional(),
                }).strict().parse(await readJson(req));
                try { validateWorkerOptions(body); } catch (cause) {
                  const message = cause instanceof Error ? cause.message : "";
                  throw new WebRequestError(message.startsWith("--ssh") ? "Enter a host name or user@host." : message.startsWith("--lima") ? "Enter a valid instance name." : message.startsWith("--target-git") ? "Enter an https:// repository URL without spaces or quotes." : "Check the environment details and try again.", 400);
                }
                const compiledBinary = import.meta.url.startsWith("file:///$bunfs/") || import.meta.url.startsWith("/$bunfs/");
                const args = [...(compiledBinary ? [] : [resolveCliEntrypoint()]), "worker", "deploy", ...(body.ssh ? ["--ssh", body.ssh] : ["--lima", body.lima ?? "zero-worker"]), ...(body.targetGit ? ["--target-git", body.targetGit] : []), ...(body.enginePort ? ["--engine-port", String(body.enginePort)] : []), ...(body.forwardProviderKey ? ["--forward-provider-key"] : []), ...(body.trustNewHost ? ["--trust-new-host"] : []), ...(opts.enginesConfig ? ["--engines-config", opts.enginesConfig] : [])];
                const result = await new Promise<WorkerDeployResult>((resolveDeploy, reject) => {
                  // foxguard: ignore[js/no-command-injection] all request values are strict-schema validated and passed as execFile argv without a shell.
                  execFile(process.execPath, args, { timeout: 3_600_000, maxBuffer: 1_000_000 }, (error, stdout, stderr) => { // foxguard: ignore[js/no-command-injection]
                    if (error) {
                      // The CLI explains what went wrong in its last stderr line; progress lines come before it.
                      const reason = (stderr.trim().split("\n").at(-1)?.replace(/^error:\s*/, "").trim() ?? "").replace(/, or add it again with --trust-new-host to trust it on first connection\./, ", or tick “This is the first time I connect to it” under Another computer or options and try again.");
                      const explained = reason.length > 0 && reason.length <= 600 && !/^\s*at /.test(reason);
                      reject(new WebRequestError(explained ? reason : "Could not set up the environment. Check that you can sign in to it with SSH, then try again.", /source checkout has not been bundled|does not include the files/.test(reason) ? 422 : 502)); return;
                    }
                    try { resolveDeploy(JSON.parse(stdout)); } catch { reject(new WebRequestError("Worker deployment returned an invalid result.", 502)); }
                  });
                });
                backends.reload();
                json(res, 202, result);
                return;
              }
              const workRecord = requestUrl.pathname.match(/^\/api\/work\/([^/]+)$/);
              if (requestUrl.pathname === "/api/work" || workRecord) {
                if (req.method !== "GET") throw new WebRequestError("Use GET to inspect work history.", 405);
                if (!engine) throw new WebRequestError("This engine does not expose work history.", 403);
                try {
                  json(res, 200, await engine.invoke(workRecord ? "get_work" : "list_work", workRecord ? { workId: decodeURIComponent(workRecord[1]!) } : {}));
                } catch (error) {
                  if (error instanceof Error && error.message === "Work record was not found in this engine.") throw new WebRequestError(error.message, 404);
                  throw error;
                }
                return;
              }
              if (requestUrl.pathname === "/api/workflow-engine/call") {
                if (!engine) throw new WebRequestError("This engine does not admit persistent workflow calls.", 403);
                if (req.method !== "POST") throw new WebRequestError("Method not allowed.", 405);
                const input = z.object({ name: z.string().min(1).max(128), args: z.record(z.string(), z.unknown()) }).strict().parse(await readJson(req));
                if (!engineRequest && typeof input.args.sessionId === "string") await assertTeamConsoleMutation(req, input.args.sessionId, teamAuth, collaboration, consoleGateway);
                json(res, 200, await engine.invoke(input.name, input.args));
                return;
              }
              const findingsDelete = parseFindingsDeletePath(req.method ?? "GET", requestUrl.pathname);
              if (findingsDelete) {
                if (engineRequest) throw new WebRequestError("This action is only available from the browser console.", 403);
                const account = teamAuth.enabled ? await teamAuth.resolveSession(req) : null;
                if (teamAuth.enabled && !account) throw new TeamAuthError("Sign in to this workspace.");
                const reply = await handleFindingsDeleteRequest(requestUrl, findingsDelete, { dbPath: opts.dbPath, account, actor: auditActor({ engineRequest, teamEnabled: teamAuth.enabled, ...(account ? { displayName: account.displayName, userId: account.userId } : {}) }) });
                json(res, reply.status, reply.data); return;
              }
              if (/^\/api\/findings\/[^/]+\/impact-assessment$/.test(requestUrl.pathname)) {
                const input = req.method === "POST" || req.method === "DELETE" ? await readJson(req) : undefined;
                const record = sharedFindings();
                if (record) {
                  const result = await handleFindingImpactOnRecord(requestUrl.pathname, req.method ?? "GET", input, record.store);
                  if (result) { json(res, result.status, result.data); return; }
                }
                const impactId = decodeURIComponent(requestUrl.pathname.split("/")[3] ?? "");
                const owner = await findingsServiceFor(opts.dbPath).sourceOfFinding(impactId);
                const result = handleFindingImpactRequest(requestUrl.pathname, req.method ?? "GET", input, { dbPath: owner?.id ?? opts.dbPath });
                if (result) { json(res, result.status, result.data); return; }
              }
              const exportScan = requestUrl.pathname.match(/^\/api\/scans\/([^/]+)\/export$/);
              if (exportScan || requestUrl.pathname === "/api/findings/export") {
                if (req.method !== "GET") throw new WebRequestError("Use GET to export a report.", 405);
                const requestedFormat = requestUrl.searchParams.get("format") ?? "json";
                const format = requestedFormat === "md" ? "markdown" : requestedFormat;
                if (!isReportExportFormat(format)) throw new WebRequestError("Unsupported report export format.", 400);
                const report = exportScan
                  ? retainedScanSnapshot(decodeURIComponent(exportScan[1]!), engine?.resolveScanDatabase(decodeURIComponent(exportScan[1]!)) ?? (await findingsServiceFor(opts.dbPath).sourceOfScan(decodeURIComponent(exportScan[1]!)))?.id ?? opts.dbPath)
                  : await retainedFindingsAcrossDatabases((requestUrl.searchParams.get("ids") ?? "").split(",").filter(Boolean), opts.dbPath);
                const artifact = await exportReport(report, format, exportScan ? `0-scan-${decodeURIComponent(exportScan[1]!)}` : "0-findings");
                res.writeHead(200, { "Content-Type": artifact.contentType, "Content-Disposition": `attachment; filename="${artifact.filename}"`, "Content-Length": artifact.body.byteLength, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
                res.end(artifact.body);
                return;
              }
              // Red team runs and setup, and model scans: files inside the folder this console was started in, the same folder the local engine registers.
              // Model scan history is kept in the state dir.
              if (requestUrl.pathname.startsWith("/api/redteam/")) {
                const { handleRedteamRequest } = await import("../web/redteam-routes.js");
                const redteamMember = engineRequest ? undefined : await teamAuth.resolveSession(req);
                if (await handleRedteamRequest(req, res, requestUrl, { root: opts.engineWorkspace ?? process.cwd(), dbPath: opts.dbPath, publicOrigin, stateDir: teamDirectory ?? homeStateDir(), actor: () => redteamMember?.displayName,
                  ...(teamAuth.enabled ? { reviewIdentity: (_req, id) => id ? teamAuth.lookupUser(id) : redteamMember ?? null } : {}),
                  teams: () => (engineRequest ? null : redteamMember?.teams ?? null), teamNames: () => teamAuth.teamNames() })) return;
              }
              // Prompt files, versions and labels of the same project folder; `GET /api/prompts/<name>?label=` is the runtime read.
              if (requestUrl.pathname === "/api/prompts" || requestUrl.pathname.startsWith("/api/prompts/")) {
                const { handlePromptsRequest } = await import("../web/prompts-routes.js");
                const promptsMember = engineRequest ? undefined : await teamAuth.resolveSession(req);
                if (await handlePromptsRequest(req, res, requestUrl, { root: opts.engineWorkspace ?? process.cwd(), actor: () => promptsMember?.displayName, teams: () => (engineRequest ? null : promptsMember?.teams ?? null) })) return;
              }
              const consoleHandled = await handleWebConsoleApiRequest(req, res, requestUrl, consoleGateway, operator, workflows, github, sentinels, engineRequest ? undefined : { auth: teamAuth, collaboration }, skills, webhookConsole);
              if (consoleHandled) return;
              const auditMember = engineRequest ? null : await teamAuth.resolveSession(req);
              const handled = await handleApiRequest(req, res, requestUrl.pathname, opts.dbPath, controlToken, engineBearer, engine ? id => engine!.resolveScanDatabase(id) : undefined, (() => {
                const member = engineRequest ? null : auditMember;
                return { engineRequest, teamEnabled: teamAuth.enabled, ...(member ? { displayName: member.displayName, userId: member.userId } : {}) };
              })(), memberScope);
              if (!handled) json(res, 404, { error: "Not found" });
              return;
            }

            if (devUrl) {
              if (req.method !== "GET" && req.method !== "HEAD") throw new WebRequestError("Asset method not allowed.", 405);
              const assetUrl = new URL(`${requestUrl.pathname}${requestUrl.search}`, devUrl);
              const response = await fetch(assetUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
              const contentType = response.headers.get("content-type") ?? "application/octet-stream";
              const data = Buffer.from(await response.arrayBuffer());
              if (data.length > 16_000_000) throw new WebRequestError("Development asset is too large.", 413);
              const body = contentType.includes("text/html")
                ? data.toString("utf8").replace("</head>", `<meta name="0-control-token" content="${controlToken}"></head>`)
                : data;
              res.writeHead(response.status, { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...frameProtectionHeaders() });
              res.end(req.method === "HEAD" ? undefined : body);
              return;
            }
            if (!assetDir) { json(res, 404, { error: "This console serves the API only; the web app is not installed." }); return; }
            const explicitAsset = resolveAssetPath(assetDir, requestUrl.pathname);
            if (explicitAsset) {
              sendFile(res, explicitAsset, controlToken);
              return;
            }

            // Only real file requests miss; a route whose last segment has a dot (plugin:foxguard.scanner) is an app route.
            if (STATIC_ASSET_EXTENSION.test(extname(requestUrl.pathname)) || requestUrl.pathname.startsWith("/assets/")) {
              json(res, 404, { error: "Asset not found" });
              return;
            }

            // Inject the control token into HTML so the dashboard JS can read it.
            sendFile(res, join(assetDir, "index.html"), controlToken);
          } catch (err) {
            if (res.headersSent) { res.destroy(); return; }
            if (isServiceUnavailable(err)) {
              res.setHeader("Retry-After", "5");
              json(res, 503, { error: SERVICE_UNAVAILABLE_MESSAGE, code: "service_unavailable" });
              return;
            }
            json(res, errorStatusCode(err), { error: err instanceof Error ? err.message : "Web application request failed." });
          }
        });
        let dashboardAssetsCleaned = false;
        let unregisterLocalEngine: (() => void) | undefined;
        const cleanupDashboardAssets = () => {
          if (dashboardAssetsCleaned) return;
          dashboardAssetsCleaned = true;
          unregisterLocalEngine?.();
          cleanupAssetDir?.();
        };
        server.once("close", cleanupDashboardAssets);

        let retriedPort = false;
        server.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EADDRINUSE" && port !== 0 && !retriedPort && !serverMode) {
            retriedPort = true;
            console.log(chalk.gray(`  Port ${port} is in use; opening the web console on a free port.`));
            server.listen(0, host, onListening);
            return;
          }
          console.error(`Unable to start the web console: ${error.message}`);
          cleanupDashboardAssets();
          process.exit(1);
        });
        const onListening = () => {
          const address = server.address();
          if (address && typeof address !== "string") {
            origin = `http://${originHost.includes(":") ? `[${originHost}]` : originHost}:${address.port}`;
          }
          const url = origin;
          if (address && typeof address !== "string") boundPort = address.port;
          try {
            unregisterLocalEngine = registerLocalEngine({ url, token: controlToken, engineId: localHandshake.engineId, serverInstanceId: localHandshake.serverInstanceId!, pid: process.pid, workspace: opts.engineWorkspace ?? process.cwd() }, opts.dbPath);
          } catch (error) {
            console.error(error instanceof Error ? error.message : "Unable to register the local engine.");
            void Promise.resolve().then(shutdown);
            return;
          }
          console.log(chalk.red.bold("  ◆ 0") + chalk.gray(" console"));
          console.log(chalk.gray(`  ${serverMode ? publicUrl || `http://${host.includes(":") ? `[${host}]` : host}:${address && typeof address !== "string" ? address.port : port}` : url}`));
          if (serverGuard) {
            console.log(chalk.gray(`  Server mode: single node, one process owns the database. Allowed hosts: ${allowedHosts.join(", ") || publicUrl}`));
            if (generatedAccess) {
              console.log(chalk.yellow.bold("  Access token (shown once; stored 0600 at " + (generatedAccess.path ?? "the state directory") + "):"));
              console.log(`  ${generatedAccess.token}`);
            }
            if (!serverGuard.trustsProxy && !isLoopbackDashboardHost(host)) {
              console.error(chalk.red.bold("  WARNING: listening on a network address without a trusted TLS proxy. Plain HTTP exposes the access token and the session cookie. Put a TLS-terminating proxy in front and pass --trusted-proxy and --public-url, or keep this port private."));
            }
          }
          phase = "ready";
          if (opts.readyJson || serverMode) console.log(`ZERO_DASHBOARD_READY ${JSON.stringify({ url: serverMode && publicUrl ? publicUrl : url, ...(serverMode ? { mode: "server" } : {}) })}`);
          if (opts.openPath) console.log(`  ${url}${page}`);
          console.log(chalk.gray("  Ctrl+C to stop"));
          updates.start();
          if (opts.open !== false && !serverMode) openBrowser(`${url}${page}`);
        };
        server.listen(port, host, onListening);

        let shuttingDown = false;
        const shutdown = () => {
          if (shuttingDown) return;
          shuttingDown = true;
          phase = "draining";
          updates.stop();
          // Stop accepting, end long-lived streams, let ordinary requests finish within the deadline, then dispose and exit 0.
          const drainMs = shutdownSeconds * 1000;
          const failsafe = setTimeout(() => { console.error("0: shutdown deadline exceeded; exiting."); process.exit(1); }, drainMs + 10_000); failsafe.unref();
          // Shared database: resign the scheduler role and return unfinished jobs while this replica finishes its requests.
          const haDrain = ha ? ha.drain({ graceMs: drainMs }).then(result => { if (result.released > 0) console.log(chalk.gray(`  Returned ${result.released} unfinished job${result.released === 1 ? "" : "s"} to the queue.`)); }, () => undefined) : undefined;
          const closed = new Promise<void>(resolveClosed => server.close(() => resolveClosed()));
          server.closeIdleConnections();
          for (const response of activeResponses) if (String(response.getHeader("content-type") ?? "").includes("text/event-stream")) response.end();
          const drained = new Promise<void>(resolveDrain => {
            const deadline = Date.now() + drainMs;
            const poll = setInterval(() => { server.closeIdleConnections(); if (activeResponses.size === 0 || Date.now() >= deadline) { clearInterval(poll); resolveDrain(); } }, 100);
            poll.unref?.();
          });
          void drained.then(() => {
          stopHostReconnect?.(); hostRepairAbort.abort();
          services.remoteProviderRelays.dispose();
          void localProviderSessions.dispose().then(() => { modelBackends.dispose(); backends.dispose(); return engine?.dispose(); }).then(() => sentinels.dispose()).then(() => auditSink?.stop()).then(() => siemPush?.stop()).then(() => haDrain).then(() => sharedFindings()?.stop()).then(() => haFindings?.close()).then(() => ha?.close()).then(() => threadReplicator?.shutdown(() => consoleGateway.closeAll())).then(() => workerPublisher?.stop()).then(() => haSessions?.store.close()).then(() => consoleGateway.closeAll()).then(() => workflows.dispose()).finally(() => {
            operator.dispose();
            closeSharedDbs();
            github.dispose();
            for (const response of activeResponses) response.end();
            void closed.then(() => {
              cleanupDashboardAssets();
              if (restartRequested?.supervised) console.log(chalk.gray(`  Updated to ${restartRequested.version}. Exiting so the service manager starts it again.`));
              else if (restartRequested) {
                const compiled = import.meta.url.startsWith("file:///$bunfs/") || import.meta.url.startsWith("/$bunfs/");
                const pid = spawnRestart(restartCommand({ execPath: process.execPath, argv: process.argv, execArgv: process.execArgv, compiled, port: boundPort }));
                console.log(chalk.gray(`  Updated to ${restartRequested.version}. Restarted as process ${pid ?? "?"}.`));
              }
              process.exit(0);
            });
            server.closeAllConnections();
          });
          });
        };
        requestShutdown = shutdown;
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      } catch (error) {
        stopHostReconnect?.(); hostRepairAbort.abort();
        await localProviderSessions.dispose();
        modelBackends.dispose(); backends.dispose();
        await startupSentinels?.dispose().catch(() => {});
        await startupGateway?.closeAll().catch(() => {});
        await startupWorkflows?.dispose().catch(() => {});
        startupOperator?.dispose();
        startupGitHub?.dispose();
        await engine?.dispose().catch(() => {});
        await sharedFindings()?.stop().catch(() => {});
        configureSharedFindings(undefined);
        await haFindings?.close().catch(() => {});
        await ha?.close().catch(() => {});
        startupAssetCleanup?.();
        throw error;
      }
    });
  enginesConfigOption(web, "Trusted engine connection registry JSON (default ~/.0/engines.json)");
}

export { buildWorkflowSummary } from "../web/dashboard-summaries.js";
