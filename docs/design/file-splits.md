# Splitting the largest source files

Five files are big enough that unrelated features collide in them. The Lines column is the size before the split and, where the split landed, the size after it:

| File | Lines | Status |
|---|---|---|
| `packages/engine/src/runtime/llm-api/runtime.ts` | 3,166, now 2,000 | partly done: helpers, `consumeResponsesStream` and admission moved (#850, #865); the per-wire `executeNative` split remains |
| `packages/engine/src/agent/tools.ts` | 3,149, now 1,159 | done (move-only): finding pipeline, leaf tools and subagents moved (#857, #867); shell and skills stay on the class |
| `packages/engine/src/agent/native-loop/run.ts` | 1,986, now 1,093 | partly done (move-only): finding ingest, coordinator supervision, tool context, journal seeding, turn injections, tool execution and pre-call compaction moved; the model-call and error-recovery control flow stays |
| `packages/cli/src/web/console-gateway.ts` | 1,880, now 628 | done (move-only): pure helpers, then the class-bound parts (#852, #866) |
| `packages/engine/src/shared/types.ts` | 1,969 | done (move-only, see the end) |

Target: every resulting module is under 800 lines. Every split is move-only first (identical code, same behaviour);
behaviour changes ride in separate PRs. The rules that bound all of them:

- `scripts/check-architecture.mjs` stays green. New files inside one `packages/engine/src/<dir>` add no new top-level
  directory cycle, so new modules stay in the directory of the file they come from.
- The only files allowed to construct an LLM runtime are listed in `RUNTIME_CONSTRUCTION_ALLOWED`
  (`api-runtime.ts`, `llm-api/runtime.ts`, `pi/runtime.ts`). A module extracted from `runtime.ts` must not contain
  `new LlmApiRuntime(` or `LlmApiRuntime.fromPrivateWorkerBinding(`; the code that does (`forkForSubagent`,
  `fromPrivateWorkerBinding`) stays in `runtime.ts`.
- `agent/CLAUDE.md` rules still hold after a move: Zod validation before any side effect, bounds in the schema, small
  sub-steps. A split must not move validation behind a side effect.
- The model-visible tool list stays the seven tools of `core-toolset.md`. Moving a handler never changes a tool
  definition, a pack declaration or the skill-to-pack wiring in `session.ts`.

## 1. `packages/engine/src/runtime/llm-api/runtime.ts` (3,166)

### Responsibilities (read from the file)

| Lines | Responsibility |
|---|---|
| 25-100 | module state, `PrivateWorkerRuntimeBinding`, `LlmApiRuntime` fields and constructor |
| 100-345 | configuration (`applyConfiguration`), cyber access-program state and receipts |
| 353-435 | private-worker binding export/import (`exportPrivateWorkerBinding`, `fromPrivateWorkerBinding`, `applyPrivateWorkerBinding`) |
| 435-690 | selection: connection identity, reasoning effort, model catalogues, `reconfigure*`, accessible providers and models |
| 688-840 | `forkForSubagent`, completion limit, published context window, resolved model/provider/pricing |
| 844-1130 | wire shaping that is pure given config: `buildHeaders`, `ensureFreshHeaders`, `buildUrl`, `anthropicThinkingField`, `googleContents`, `logCacheUsage`, `noKeyError` |
| 1152-1296 | `getConfigurationDiagnostics` |
| 1298-1546 | gateway admission and `postWithRetry` (transport, rate limit, retry) |
| 1547-1806 | `execute`: the text-in/text-out path (request per wire, parse, observation) |
| 1807-2370 | `executeNative`: retry-on-transient loop, then request bodies for chat-completions, responses, Google and Anthropic wires |
| 2371-2560 | `executeNative` response parsing per wire, usage callbacks |
| 2563-2612 | `executeNative` error classification (abort, quota, transport) |
| 2616-3157 | `consumeResponsesStream`: SSE reader, idle and event watchdogs, reasoning summaries, output-item assembly |

`executeNativeWithObservation` alone is about 1,350 lines with shared local state, which is why this is the riskiest
file to touch.

### Proposed split (all inside `runtime/llm-api/`)

| New module | Content | Approx. lines |
|---|---|---|
| `runtime.ts` | class shell, constructor, selection/configuration/binding/fork methods, `execute*` entry points that delegate | ~750 |
| `request-headers.ts` | `buildHeaders`, `ensureFreshHeaders`, `buildUrl`, `anthropicThinkingField` as functions of a small `WireConfig` view | ~300 |
| `wire-chat.ts`, `wire-responses.ts`, `wire-anthropic.ts`, `wire-google.ts` | per-wire `buildBody(config, system, messages, tools)` and `parseResponse(json)`; `googleContents` lives in `wire-google.ts` | 250-450 each |
| `responses-stream.ts` | `consumeResponsesStream` with its watchdog closures | ~550 |
| `native-retry.ts` | the transient/refusal/retry-safe-receipt loop at 1834-1880 | ~150 |
| `request-admission-gateway.ts` | `gatewayRequestAdmission` and `postWithRetry` | ~300 |
| `diagnostics.ts` | `getConfigurationDiagnostics` | ~160 |
| `access-program.ts` | access-program state and receipts (the `AsyncLocalStorage` observation stays in the class) | ~200 |

Extracted functions take an explicit input object (the fields they read); they do not take `this`.

### Stable surface

- `runtime/llm-api/runtime.ts` keeps exporting `LlmApiRuntime` and `PrivateWorkerRuntimeBinding`. `runtime/llm-api.ts`
  (barrel), `api-runtime.ts`, `native-api.ts` and `pi/runtime.ts` import from it.
- The path `packages/engine/src/runtime/llm-api/runtime.ts` is itself named in `RUNTIME_CONSTRUCTION_ALLOWED` and
  `scripts/check-architecture.test.mjs`; do not rename it.
- No public method signature on `LlmApiRuntime` changes (they implement `Runtime` and `NativeRuntime`).

### Risk: highest of the runtime work, medium-high overall

The shared closure state in `executeNative` (`call`, `controller`, `res`, the `do` retry loop) and the watchdog timing
in `consumeResponsesStream` are pinned by `transport.test.ts`, `completion-token-limit.test.ts`,
`rate-limit-cooldown.test.ts` and the benchmark loop, which also edits around this file. Split the pure parts first
(headers, URL, `googleContents`, diagnostics: low risk), then `consumeResponsesStream` (it already takes its inputs as
parameters: medium), and leave the per-wire body split of `executeNative` for last (high).

## 2. `packages/engine/src/agent/tools.ts` (3,149)

### Responsibilities

The file is the `ToolExecutor` class plus `getToolsForRole` and `getPackToolDefinitions`; per-tool definitions already
live in `agent/tools/*.ts` and are re-exported.

| Lines | Responsibility |
|---|---|
| 1-135 | imports, re-exports, executor fields (db, context, worker tree, tool health, AsyncLocalStorage) |
| 137-300 | configuration (web search, worker policy, workspace), checkpoint export, auth env, cleanup |
| 303-450 | `execute`: correlation, authority, command gate (`_beforeCommandGate`), `_dispatch`, deferred-tool control |
| 449-600 | `finding` tool entry, tool artifacts, `shellExec` |
| 600-1108 | `saveFinding` (about 500 lines): empty-PoC gate, CVE/CWE/CVSS and path validation, finding construction, PoC steps, verification spec, impact assessment, confidence, in-memory and cross-session dedupe, source verification, persistence (db or delegated), then executed PoC and loot harvest |
| 1108-1178 | `attemptExecutedPoc`, `updateFinding` |
| 1179-1366 | `strReplace` |
| 1368-1490 | `webSearch` and its blocklist |
| 1493-1690 | skills (`listSkills`, `loadSkill`, cloud bundle) and the four code-index tools |
| 1707-1768 | `askOperator` |
| 1769-2083 | subagent state, lifecycle events, worker admission, delegated finding persistence and status update |
| 2084-2730 | `runOneSubagent`, `runPersistentLoopOnce`, `spawnPersistentAgent`, `spawnAgent`, `spawnAgentBlocking` |
| 2733-3130 | `spawnAgents`, `reportStatus`, peer messaging |
| 3133-3149 | `getToolsForRole`, `getPackToolDefinitions` |

### Proposed split (inside `agent/tools/`)

The class stays in `tools.ts` as the dispatcher and owner of state. Handlers become functions in domain modules that
receive an `ExecutorHost` (a narrow interface: `ctx`, `db`, the execution-context getter, `recordToolHealth`, the
finding hook registry below). `TOOL_DISPATCH` already maps tool names to method names; the methods remain as one-line
delegates so the dispatch table and tests do not change.

| New module | Content | Approx. lines |
|---|---|---|
| `tools.ts` | class shell, config, `execute`, gate, dispatch, delegates | ~700 |
| `tools/finding-save.ts` | `saveFinding` pipeline split into `validateFindingArgs`, `buildFinding`, `dedupeFinding`, `persistFinding` | ~600 |
| `tools/finding-update.ts` | `updateFinding` | ~120 |
| `agent/finding-hooks.ts` (+ `agent/finding-hooks/*.ts`) | the registry below and the built-in hooks | ~250 |
| `tools/str-replace.ts` | `strReplace` | ~200 |
| `tools/shell.ts` | `shellExec` | ~120 |
| `tools/web-search-exec.ts` | `webSearch`, blocklist | ~130 |
| `tools/skills-exec.ts` | `listSkills`, `loadSkill`, cloud bundle | ~200 |
| `tools/subagent-lifecycle.ts` | lifecycle base, admission, delegated persistence/status | ~330 |
| `tools/subagent-run.ts` | `runOneSubagent`, `runPersistentLoopOnce`, `spawnPersistentAgent` | ~560 |
| `tools/subagent-spawn.ts` | `spawnAgent`, `spawnAgentBlocking`, `spawnAgents`, status and peer messaging | ~700 |

### Stable surface

- `agent/tools.ts` keeps exporting `ToolExecutor`, `getToolsForRole`, `getPackToolDefinitions`, `TOOL_DEFINITIONS`,
  `sanitizedEnv` and the re-exports at lines 95-98. 48 files import `./tools.js` or `agent/tools.js`, plus
  `agent/index.ts`.
- `ToolExecutor` public methods (`execute`, `configure*`, `exportCheckpoint`, `toolHealthSummary`, `cleanup`,
  `stopPersistentAgent(s)`) and the checkpoint shape (`ToolExecutorCheckpoint`) do not change.
- `TOOL_DISPATCH` method names stay valid (`tools/dispatch.ts`, `tools/dispatch.test.ts`).

### Risk: medium-high

State is on the instance (`_msgDrainTurn`, `_assignedAgentNames`, `_workerFindings`, `_backgroundAgentQueue`), and the
subagent code is entangled with finding persistence. Start with the finding pipeline and the hook registry (where the
collisions actually happen), then the leaf tools, then subagents.

## 3. `packages/engine/src/agent/native-loop/run.ts` (2,062)

### Responsibilities

`runNativeAgentLoopInternal` (line 59 to the end) is one function; most of its parts are closures over `state`,
`config`, `toolCtx`, `loot`, `db` and `onEvent`.

| Lines | Responsibility |
|---|---|
| 51-223 | entry, option destructuring, `ToolContext` construction (`executedPoc`, `loot`, tool lists, pack loading) |
| 224-408 | execution-journal shadow mode and context routing (#494) |
| 409-480 | specialist skill pre-loading (#557) |
| 481-692 | coordinator rails (supervisor, driver authority, user-message drain) |
| 693-860 | main-loop setup, `publishSavedFinding` (finding_ingested, shadow journal, `onFindingSaved`, findings tail), cost ceiling |
| 860-1656 | per-turn work: sub-agent supervision, queued user messages, budget warnings, compaction, model call, tool batch execution, action log, loot harvest, rule injection |
| 1657-1850 | playbook detection and injection, loot injection, task-drift, oscillation, early stop |
| 1850-2062 | continuation/maintenance, trust-graph persistence, summary, return value |

### Proposed split (inside `agent/native-loop/`)

| New module | Content | Approx. lines |
|---|---|---|
| `run.ts` | entry plus the loop skeleton calling phase functions | ~600 |
| `run-context.ts` | `ToolContext` build and pack/tool-list resolution (lines 51-223) | ~250 |
| `journal-routing.ts` | shadow journal and context routing | ~250 |
| `coordinator-rails.ts` | rails, driver authority, user injection drain | ~330 |
| `turn-model-call.ts` | request preparation, compaction call, model call, transient-retry budget | ~500 |
| `turn-tools.ts` | tool batch execution, action log, tool-result blocks | ~500 |
| `turn-injections.ts` | budget warnings, playbook, loot, rules, drift, oscillation, early stop | ~400 |
| `finding-ingest.ts` | `publishSavedFinding`, moved onto the hook registry | ~150 |

Phase functions take a single explicit `LoopState` object (the existing `NativeAgentState` plus the loop-local
mutable values that are currently closed over). The mutable locals must be listed first; any local missed becomes a
silent behaviour change.

### Stable surface

- `agent/native-loop.ts` (barrel) keeps exporting `runNativeAgentLoop` and its re-exported helpers, types and
  constants; `agent/native-loop/types.ts` keeps `NativeAgentConfig`, `NativeAgentLoopOptions`, `NativeAgentState`.
- The event names and payloads emitted through `onEvent` and the event bus (`finding_ingested`, `findings_tail`,
  `loot_injected`, `rule_injected`, `cost_ceiling_exceeded`) do not change; the cloud relay and dashboard read them.

### Risk: highest

One function, 2,000 lines of closure state, and the ongoing benchmark loop edits around it. Do this last, in small
steps that each extract one phase and run the existing native-loop tests. Moving `publishSavedFinding` onto the hook
registry is the first and the least risky of them.

## 4. `packages/cli/src/web/console-gateway.ts` (1,880)

### Responsibilities

| Lines | Responsibility |
|---|---|
| 49-142 | constants, `ConsoleGatewayError`, adapter types, options, `ManagedSession` |
| 143-336 | pure request parsing and view helpers: `object`, `text`, `role`, `runtimeSelection`, `workerPolicy`, `configuration`, `json`, `publicMessages`, `attributedMessages`, `parseDecisionResponse`, `validOperatorAnswer`, `publicExport`, `messageInput` |
| 337-500 | `ConsoleGateway` creation, snapshots, tool catalog |
| 499-700 | events (page, wait, subscribe), `send`, `retry`, `cancel`, `forceStop`, queue, decisions, `clear`, `continue` |
| 707-960 | `configure`, `reloadConnection`, saved sessions (save, archive, list, search, load, resume, delete) |
| 957-1075 | workers (export, send, stop, drain) and close/delete/reap |
| 1080-1360 | `#ensureSession` (session factory, MCP, extensions, verifier), skill and workflow authoring, decision callbacks, `#startTurn` |
| 1360-1425 | turn bookkeeping, auxiliary charge, title generation |
| 1425-1603 | workflow lifecycle callbacks, queued workflow drain, idle work |
| 1604-1880 | cancellation, runtime sync, pending configuration, decisions, bus subscription, persistence, event emit helpers |

### Proposed split (inside `packages/cli/src/web/`)

| New module | Content | Approx. lines |
|---|---|---|
| `console-gateway.ts` | class, public API, session map | ~750 |
| `console-gateway-input.ts` | lines 143-336 and the constants | ~330 |
| `console-gateway-types.ts` | adapter and option types, `ManagedSession`, `ConsoleGatewayError` re-exported from the main file | ~120 |
| `console-gateway-saved.ts` | saved-session operations | ~300 |
| `console-gateway-workflows.ts` | workflow lifecycle callbacks, queued workflow drain | ~200 |
| `console-gateway-turns.ts` | `#startTurn`, cancellation, titles | ~350 |
| `console-gateway-decisions.ts` | decision queue and approvals | ~120 |

Private `#` members cannot cross files, so the class-bound parts become functions over `ManagedSession` plus a small
host interface (`emit`, `require`, `save`).

### Stable surface

- Exports stay: `ConsoleGateway`, `ConsoleGatewayError`, `ConsoleGatewaySessionFactoryInput`,
  `ConsoleGatewayOptions`, `CONSOLE_CANCELLATION_TIMEOUT_MS`, imported by `workflow-runtime.ts`,
  `console-embed-client.ts` (dynamic import), `workspace-services.ts`, `dashboard-api.ts`, `github-auth.ts`,
  `team-web.ts`, `workflow-engine-service.ts`, `commands/dashboard.ts` and the tests.
- The HTTP shapes the web app reads (`DesktopConsole*` types from `@0/engine/shared/desktop-console`) do not change.

### Risk: low for the pure helpers, medium for the class

The helpers at 143-336 have no `this`. The class parts depend on `#private` state and on event ordering that
`console-gateway.*.test.ts` and `console-window-routes.test.ts` pin.

## 5. `packages/engine/src/shared/types.ts` (1,969): done

Move-only split into domain files; `types.ts` is now a 12-line barrel.

| File | Content |
|---|---|
| `scan-config.ts` | scan configuration, plans and execution, auth, multi-identity access-control (`ScanConfig`, `ScanPlan`, `validateScanPlan`, `AuthConfig`) |
| `attack-template.ts` | `Severity`, `AttackCategory`, templates, scan context |
| `finding.ts` | `Finding` and its statuses, triage and publishability vocabularies, kernel types, `InlineValidationVerdict`, `RootCause` |
| `case-graph.ts` | agent verdicts, cases, work items, pipeline events, agent sessions, `Evidence` |
| `poc-verification.ts` | PoC step graph and `VerificationSpec` |
| `crash-report.ts` | kernel crash reports, `IngestConfig` |
| `attack-result.ts` | attack results, pipeline stages |
| `scan-report.ts` | scan warnings, coverage, `ScanReport`, `ReportSummary` |
| `audit.ts` | package audit types |
| `review.ts` | source code review types |

Stable surface, all unchanged: `./types.js` (the barrel), `shared/index.ts` (`export * from "./types.js"`, giving
`@0/engine/shared`) and the `./shared/*` export (`@0/engine/shared/types`). The web app's browser-safe leaves
(`attacker-impact`, `backend-protocol`, `desktop-console`, `executed-poc`, `finding-display-id`, `provider-refusal`,
`reproduction`, `scan-prompt`, `security-workflow-templates`, `security-workflows`, `slash-commands`) are untouched; the five that mention `./types.js` use `import type`, so
nothing from `types.ts` is loaded at runtime. The new files contain types and one pure function (`validateScanPlan`), so the
barrel adds no Node-only import to any browser path.

## Finding lifecycle extension seam

### Problem

Everything that should happen when a finding is saved is written inline, in two places:

- `ToolExecutor.saveFinding` (`agent/tools.ts`), after `this.ctx.findings.push(finding)`:
  `attemptExecutedPoc(finding)` (the executed-PoC feature) and `this.ctx.loot?.harvestFromFinding(finding)`
  (loot ledger, 0#567). The validation and enrichment steps before persistence (verification spec, source
  verification and publishability, hybrid confidence, impact assessment) are inline in the same method.
- `publishSavedFinding` (`agent/native-loop/run.ts`), after the tool result: the `finding_ingested` bus event, the
  shadow-journal entry, `onFindingSaved`, and the `findings_tail` event.

A new feature (executed PoC, variants, code-index) edits one of these methods, so every one of them conflicts with
every other.

### Proposal: a registry of lifecycle hooks

New module `packages/engine/src/agent/finding-hooks.ts`:

```ts
export type FindingHookPhase = "saved" | "updated";

export interface FindingHookEvent {
  phase: FindingHookPhase;
  finding: Finding;            // the persisted record; hooks may add fields via the supplied setters only
  args: Record<string, unknown>; // the validated tool arguments
  persisted: "db" | "delegated" | "memory";
  ctx: ToolContext;
  db: osecDB | null;
  signal?: AbortSignal;
}

export interface FindingHook {
  id: string;                  // unique, used in logs and tool-health events
  phase: FindingHookPhase;
  order: number;               // lower runs first; ties broken by id
  run(event: FindingHookEvent): void | Promise<void>;
}

export class FindingHookRegistry {
  register(hook: FindingHook): void;     // throws on duplicate id
  run(phase: FindingHookPhase, event: Omit<FindingHookEvent, "phase">): Promise<void>;
}
```

Rules, so the seam stays safe:

1. Hooks run only after the finding is persisted and pushed to `ctx.findings`. They cannot reject or roll back a save;
   a throw (or abort) is caught per hook, recorded through `recordToolHealth` with the hook id, and never fails the
   save. This is the contract the two existing inline hooks already follow ("best-effort, never blocks the save").
2. Hooks run sequentially in `order`, each awaited, honouring `signal`, so results are deterministic.
3. Hooks see only the persisted record and validated arguments, never raw model text, so they do not bypass the
   Zod-before-side-effect rule in `agent/CLAUDE.md`.
4. Persistence itself (`db.saveFinding`, delegated persistence, dedupe) stays in the core pipeline. A later,
   separate `enrich` phase (pre-persist, may amend the draft) is out of scope until a feature needs it.
5. Registration is explicit: each feature adds one file under `agent/finding-hooks/` and one line in
   `agent/finding-hooks/index.ts` (`builtinFindingHooks(deps)`), which `ToolExecutor` and the loop consume. That
   one-line, append-only list conflicts far less than a 500-line method.
6. The loop-level hooks need closures (`onEvent`, `shadowJournal`, `state.turnCount`), so the loop registers its own
   hooks on the same registry instance per run (`registry.register(...)` in `runNativeAgentLoopInternal`), and the
   executor runs the `saved` phase at the end of `saveFinding`. Hooks that must see the tool result (the bus event
   and the journal) read it from `args` plus `finding`, which is why `FindingHookEvent` carries both.

### Existing inline hooks that move onto it

| Today | Where | Phase / order | Notes |
|---|---|---|---|
| `attemptExecutedPoc(finding)` | `tools.ts` ~1108 | `saved`, 100 | already best-effort; reads `ctx.executedPoc`, `db`, `signal` |
| `ctx.loot?.harvestFromFinding(finding)` | `tools.ts` ~1096 | `saved`, 200 | already in try/catch |
| `finding_ingested` bus event | `run.ts` `publishSavedFinding` | `saved`, 300 | must still skip when `config.suppressFindingEvents` and only for `message === "Finding saved"` |
| shadow-journal `finding` entry | `run.ts` | `saved`, 310 | needs `{...f, ...input}`: pass through `args` |
| `onFindingSaved` callback | `run.ts` | `saved`, 320 | caller-supplied sink; failures already swallowed |
| `findings_tail` line | `run.ts` | `saved`, 330 | gated on `coordinatorRailsEnabled` |
| delegated status update (`updateDelegatedFinding`) | `tools.ts` `updateFinding` | `updated`, 100 | second step, after `saved` is in place |
| code-index variant search seeded from a saved finding | not wired today | new `saved` hook | the first feature to add by file, not by editing `tools.ts` |

The order numbers keep today's sequence: executed PoC and loot first (inside the tool), then the loop's event, journal,
callback and tail. Changing behaviour (for example, running the executed PoC after the callback) is a separate
decision.

### Migration order for the seam

1. Add the registry and its tests with no callers.
2. Move `attemptExecutedPoc` and the loot harvest onto it in `saveFinding` (the executor owns the default registry).
3. Move `publishSavedFinding` onto it in `run.ts`.
4. `updateFinding` and `updated` phase.
5. New features add hooks as files.

## Recommended order, lowest to highest risk

Status is checked against `git log` on `main`.

1. `shared/types.ts` into domain files (types only, no runtime effect). Done (#833).
2. `console-gateway.ts`: extract the pure parsing and view helpers (143-336), constants and types. Done (#852).
3. `runtime.ts`: extract the pure wire shaping (headers, URL, `googleContents`, thinking field), diagnostics and
   access-program state. Done (#850).
4. Finding hook registry (new module, no callers), then move the two hooks in `saveFinding` onto it, and the loop
   hooks in `run.ts` onto a second registry instance. Done (#838).
5. `tools.ts`: split `saveFinding` into its pipeline stages in `tools/finding-save.ts`, then the leaf tools
   (`strReplace`, web search, ask-operator, `updateFinding`). Done (#857); `shellExec` and the skill tools stayed on
   the class.
6. `runtime.ts`: extract `consumeResponsesStream` and the gateway admission / `postWithRetry` code. Done (#865).
7. `console-gateway.ts`: class-bound parts (saved sessions, workflows, turns, decisions). Done (#866).
8. `tools.ts`: subagent lifecycle, run and spawn modules (`tools/subagent-{lifecycle,run,spawn,host}.ts`). Done (#867).
9. `run.ts`: `publishSavedFinding` onto the hooks, then one phase at a time. Done in this change as
   `native-loop/{coordinator-supervision,finding-ingest,run-context,journal-routing,turn-injections,turn-tools,turn-compaction}.ts`
   (each a factory or function over an explicit host view; 1,986 to 1,093 lines). Left in place: option handling,
   the pack-tool refresh, the model call, usage accounting, error and overflow recovery, the early-stop check and
   the end-of-run summary, because they are `break`/`continue` control flow over loop-local counters.
10. `runtime.ts`: the per-wire request and response split of `executeNative`, last because it is the largest single
    method and the benchmark loop is most sensitive to it. Remaining.

Each step is one PR, move-only, with the targeted tests of the files it touches and `node scripts/check-architecture.mjs`.
