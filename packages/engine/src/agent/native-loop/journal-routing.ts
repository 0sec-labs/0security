import * as fs from "node:fs";
import type { NativeMessage } from "../../runtime/types.js";
import type { ToolContext } from "../types.js";
import { features } from "../../config/features.js";
import type { maybeCreateTrustGraphSession } from "../trust-graph-runtime.js";
import { seedFromJournal, buildInitialPrompt, type PersistedNativeToolContext } from "./run-support.js";
import type { NativeAgentConfig, NativeAgentLoopOptions } from "./types.js";

/** What the conversation seed reads. It writes only through `toolCtx` (findings, results, target info). */
export interface JournalRoutingHost {
  config: NativeAgentConfig;
  db: NativeAgentLoopOptions["db"];
  onEvent: NativeAgentLoopOptions["onEvent"];
  toolCtx: ToolContext;
  sessionId: string;
  trustGraph: ReturnType<typeof maybeCreateTrustGraphSession>;
  memoryPath: string;
}

export function seedConversation(host: JournalRoutingHost) {
  const { config, db, onEvent, toolCtx, sessionId, trustGraph, memoryPath } = host;

  let messages: NativeMessage[] = [];
  let turnCount = 0;

  // ── Execution-journal context routing (#494, slice 2, flag-gated, OFF) ──
  // When ZERO_FEATURE_JOURNAL_REHYDRATE is on, seed the loop's context off
  // the durable on-disk journal (rehydrateContext + renderSeedMessages)
  // instead of the truncated 40-message DB session blob. This is the slice
  // that routes the loop OFF the journal. Independent of the shadow-WRITE flag
  // (executionJournal): rehydrate is a READER, so it only fires when a journal
  // was actually written for this run. A fresh run rehydrates to empty, which
  // falls through to the identical fresh-start prompt below — so the flag only
  // changes behaviour on RESUME of an already-journaled run. Missing / empty /
  // corrupt journals fall back to the DB-blob path and never crash the loop.
  let rehydratedFromJournal = false;
  if (features.journalRehydrate) {
    const seed = seedFromJournal(config.scanId, (reason, detail) => {
      onEvent?.("journal_rehydrate_fallback", {
        sessionId,
        scanId: config.scanId,
        reason,
        detail: detail instanceof Error ? detail.message : detail,
      });
    });
    if (seed.seeded) {
      messages = seed.messages;
      turnCount = seed.turnCount;
      toolCtx.findings = seed.findings;
      rehydratedFromJournal = true;
      onEvent?.("journal_rehydrated", {
        sessionId,
        scanId: config.scanId,
        turnCount,
        messageCount: messages.length,
        findingCount: seed.findings.length,
      });
    }
  }

  // Replay conversation state; executable definitions come from the durable
  // source library, never metadata-only snapshots with missing implementations.
  const existingSession = config.sessionId && db ? db.getSessionById(config.sessionId) : undefined;
  if (existingSession && (existingSession.status === "paused" || rehydratedFromJournal)) {
    const ctx = JSON.parse(existingSession.toolContext) as Partial<PersistedNativeToolContext>;
    if (!rehydratedFromJournal) {
      messages = JSON.parse(existingSession.messages) as NativeMessage[];
      turnCount = existingSession.turnCount;
      toolCtx.findings = ctx.findings ?? [];
      toolCtx.attackResults = ctx.attackResults ?? [];
      toolCtx.targetInfo = ctx.targetInfo ?? {};
      onEvent?.("session_resumed", { sessionId, turnCount, messageCount: messages.length });
    }
  }

  // If fresh start, add the initial user message
  if (messages.length === 0) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: buildInitialPrompt(config) }],
    });

    // 0#771 — on a fresh start, inject this target's prior-scan footholds
    // (hash + redacted preview only) alongside the normal in-scan loot render.
    // Gated on the opt-in `trustGraph` session: when absent this whole block is
    // skipped, so the fresh-start prompt is byte-identical to today. "" render
    // (no prior footholds) is also skipped — no empty message is pushed.
    if (trustGraph) {
      try {
        const priorText = trustGraph.renderPriorFootholds(config.target);
        if (priorText) {
          messages.push({
            role: "user",
            content: [{ type: "text", text: priorText }],
          });
          onEvent?.("prior_footholds_injected", {
            scanId: config.scanId,
            count: trustGraph.priorCount,
          });
        }
      } catch {
        /* prior-footholds injection is best-effort */
      }
    }

    // Clean up external memory file at the start of a new scan (not between retries)
    if (features.externalMemory && (config.retryCount ?? 0) === 0) {
      try { fs.unlinkSync(memoryPath); } catch { /* file may not exist */ }
    }
  }

  return { messages, turnCount };
}
