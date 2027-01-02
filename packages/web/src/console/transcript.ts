import type {
  ConsoleSessionSnapshot,
  ConsoleMessageAuthor,
  ConsoleMessageInput,
  ConsoleTurnOutcome,
  DesktopConsoleDecision,
  DesktopConsoleEvent,
  DesktopConsoleSessionStatus,
  DesktopConsoleTurnBudget,
  DesktopConsoleUsage,
} from "@0/engine/shared";

export interface ToolCallState {
  id: string;
  name: string;
  arguments: unknown;
  result?: unknown;
  isRunning: boolean;
  /** Committed in the assistant message but not started yet: the engine runs a round's calls one after another. */
  queued?: boolean;
}

export interface DecisionState extends DesktopConsoleDecision {
  resolved: boolean;
  approved?: boolean;
}

export type TurnSegment =
  | { type: "assistant"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tools"; toolIds: string[] };

export interface ReducedTurn {
  id: string;
  startedAt?: string;
  endedAt?: string;
  user: { text: string; sequence: number; author?: ConsoleMessageAuthor; attachments?: ConsoleMessageInput["attachments"] };
  assistantText: string;
  reasoningText: string;
  toolCalls: ToolCallState[];
  /** Chronological presentation; aggregate text/calls remain for other consumers. */
  segments?: TurnSegment[];
  decisions: DecisionState[];
  notices: string[];
  /** The provider is rate limiting or erroring; the request retries at `resumeAt` (epoch ms). Cleared once output resumes. */
  retry?: { reason: "rate_limited" | "provider_error"; attempt: number; maxAttempts: number; resumeAt: number };
  usage?: DesktopConsoleUsage;
  budget?: DesktopConsoleTurnBudget;
  stopReason?: string;
  error?: string;
  outputCap?: unknown;
  /** The conversation was compacted while this turn ran. */
  compacted?: boolean;
  isComplete: boolean;
  isWorking: boolean;
}

function createTurn(id: string, text: string, sequence: number): ReducedTurn {
  return {
    id,
    user: { text, sequence },
    assistantText: "",
    reasoningText: "",
    toolCalls: [],
    segments: [],
    decisions: [],
    notices: [],
    isComplete: false,
    isWorking: false,
  };
}

function appendTextSegment(turn: ReducedTurn, type: "assistant" | "reasoning", text: string) {
  if (!text) return;
  const segments = turn.segments ??= [];
  const last = segments.at(-1);
  if (last?.type === type) last.text += text;
  else segments.push({ type, text });
}

function appendToolSegment(turn: ReducedTurn, id: string) {
  const segments = turn.segments ??= [];
  const last = segments.at(-1);
  if (last?.type === "tools") last.toolIds.push(id);
  else segments.push({ type: "tools", toolIds: [id] });
}

/** Match unchanged source blocks in order, allowing only separators between them. */
function alignAssistantSegments(segments: TurnSegment[], text: string): TurnSegment[] | undefined {
  if (!segments.some(segment => segment.type === "assistant")) return;
  let offset = 0;
  const aligned: TurnSegment[] = [];
  for (const segment of segments) {
    if (segment.type !== "assistant") { aligned.push(segment); continue; }
    const index = text.indexOf(segment.text, offset);
    if (index < 0 || text.slice(offset, index).trim()) return;
    aligned.push({ ...segment, text: text.slice(offset, index) + segment.text });
    offset = index + segment.text.length;
  }
  if (text.slice(offset).trim()) return;
  const last = aligned.findLast(segment => segment.type === "assistant");
  if (last?.type === "assistant") last.text += text.slice(offset);
  return aligned;
}

/** Preserve text/tool boundaries when the terminal aggregate confirms streamed text. */
function reconcileAssistantSegments(turn: ReducedTurn, text: string) {
  const segments = turn.segments ??= [];
  const previous = segments.flatMap(segment => segment.type === "assistant" ? [segment.text] : []).join("");
  if (previous === text) return;
  const aligned = alignAssistantSegments(segments, text);
  if (aligned) { turn.segments = aligned; return; }
  if (text.startsWith(previous)) { appendTextSegment(turn, "assistant", text.slice(previous.length)); return; }
  if (previous.startsWith(text)) {
    let remaining = text.length;
    turn.segments = segments.flatMap<TurnSegment>(segment => {
      if (segment.type !== "assistant") return [segment];
      const kept = segment.text.slice(0, remaining); remaining -= kept.length;
      return kept ? [{ ...segment, text: kept }] : [];
    });
    return;
  }
  if (previous && text.endsWith(previous)) {
    const first = segments.find(segment => segment.type === "assistant");
    if (first?.type === "assistant") first.text = text.slice(0, text.length - previous.length) + first.text;
    return;
  }
  // A corrected final response is authoritative; do not render both versions.
  const lastTextIndex = segments.findLastIndex(segment => segment.type === "assistant");
  turn.segments = segments.flatMap<TurnSegment>((segment, index) => segment.type !== "assistant" ? [segment] : index === lastTextIndex && text ? [{ type: "assistant" as const, text }] : []);
  if (lastTextIndex < 0 && text) appendTextSegment(turn, "assistant", text);
}

function completeTurn(turn: ReducedTurn) {
  turn.retry = undefined;
  turn.isComplete = true;
  turn.isWorking = false;
  for (const decision of turn.decisions) decision.resolved = true;
  for (const tool of turn.toolCalls) { tool.isRunning = false; tool.queued = false; }
}

function applyOutcome(turn: ReducedTurn, outcome: ConsoleTurnOutcome) {
  // Final text is authoritative, including an intentionally empty response. A stopped turn reports no
  // final text, so what already streamed stays as the reply the operator saw.
  if (!(outcome.stopReason === "cancelled" && !outcome.assistantText && turn.assistantText)) {
    reconcileAssistantSegments(turn, outcome.assistantText);
    turn.assistantText = outcome.assistantText;
  }
  turn.budget = outcome.budget;
  turn.stopReason = outcome.stopReason;
  turn.outputCap = outcome.outputCap;
  if (outcome.error !== undefined) turn.error = outcome.error;
  if (outcome.usage) {
    turn.usage = {
      ...outcome.usage,
      turnTokensUsed: outcome.budget.tokensUsed,
      turnTokenBudget: outcome.budget.tokenBudget,
      iterations: outcome.budget.iterations,
      maxToolIterations: outcome.budget.maxToolIterations,
    };
  }
  completeTurn(turn);
}

function reconcileStatus(turns: ReducedTurn[], status?: DesktopConsoleSessionStatus) {
  const active = status === "working" || status === "waiting" || status === "cancelling";
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index];
    if (index !== turns.length - 1 || !active || turn.isComplete) {
      if (status !== undefined || index !== turns.length - 1 || turn.isComplete)
        completeTurn(turn);
      else {
        turn.isWorking = false;
        for (const tool of turn.toolCalls) { tool.isRunning = false; tool.queued = false; }
      }
    } else {
      turn.isWorking = true;
      // Calls run sequentially, so with nothing confirmed running the first unstarted one is the active call.
      if (!turn.toolCalls.some(tool => tool.isRunning)) {
        const next = turn.toolCalls.find(tool => tool.queued && tool.result === undefined);
        if (next) { next.queued = false; next.isRunning = true; }
      }
    }
  }
}

// Starts are scoped to the current turn, but a late result can refer to an older turn.
class ReplayTools {
  private readonly latest = new Map<string, { turn: ReducedTurn; tool: ToolCallState }>();

  private segmentTurn?: ReducedTurn;
  private readonly segmentIds = new Set<string>();

  constructor(turns: ReducedTurn[] = []) {
    for (const turn of turns) {
      for (const tool of turn.toolCalls) {
        if (!this.find(tool.id, turn)) this.latest.set(tool.id, { turn, tool });
      }
    }
  }

  find(id: string, turn?: ReducedTurn) {
    const match = this.latest.get(id);
    return !turn || match?.turn === turn ? match?.tool : undefined;
  }

  add(turn: ReducedTurn, tool: ToolCallState) {
    turn.toolCalls.push(tool);
    if (!this.find(tool.id, turn)) this.latest.set(tool.id, { turn, tool });
    this.appendSegment(turn, tool.id);
  }

  appendSegment(turn: ReducedTurn, id: string) {
    // A restored snapshot can have a partial display chronology.
    if (this.segmentTurn !== turn) {
      this.segmentTurn = turn;
      this.segmentIds.clear();
      for (const segment of turn.segments ?? []) {
        if (segment.type === "tools") for (const saved of segment.toolIds) this.segmentIds.add(saved);
      }
    }
    if (this.segmentIds.has(id)) return;
    this.segmentIds.add(id);
    appendToolSegment(turn, id);
  }
}

export function reduceTurns(
  events: DesktopConsoleEvent[],
  status?: DesktopConsoleSessionStatus,
): ReducedTurn[] {
  let turns: ReducedTurn[] = [];
  let tools = new ReplayTools();
  // New requests are turn-local, but a resolution can arrive after the next prompt.
  const latestDecision = new Map<string, { turn: ReducedTurn; decision: DecisionState }>();
  let current: ReducedTurn | undefined;
  let eventStatus: DesktopConsoleSessionStatus | undefined;
  let separateReasoning = false;
  const ensureTurn = (sequence: number) => {
    if (!current) {
      current = createTurn(`leading-${sequence}`, "", sequence);
      turns.push(current);
    }
    return current;
  };

  for (const event of events) {
    switch (event.type) {
      case "session": {
        eventStatus = event.session.status;
        break;
      }
      case "snapshot": {
        turns = reduceConversation(event.snapshot);
        tools = new ReplayTools(turns);
        latestDecision.clear();
        for (const turn of turns) {
          for (const decision of turn.decisions) latestDecision.set(decision.id, { turn, decision });
        }
        current = turns[turns.length - 1];
        eventStatus = event.snapshot.session.status;
        break;
      }
      case "clear": {
        turns = [];
        tools = new ReplayTools();
        latestDecision.clear();
        current = undefined;
        break;
      }
      case "user": {
        if (current && !current.isComplete) completeTurn(current);
        current = createTurn(`turn-${event.sequence}`, event.text, event.sequence);
        current.startedAt = event.occurredAt;
        current.user.attachments = event.attachments;
        if (event.author) current.user.author = event.author;
        turns.push(current);
        break;
      }
      case "assistant-delta": {
        const turn = ensureTurn(event.sequence);
        turn.retry = undefined;
        if (!turn.isComplete) { turn.assistantText += event.text; appendTextSegment(turn, "assistant", event.text); }
        break;
      }
      case "reasoning-delta": {
        const turn = ensureTurn(event.sequence);
        turn.retry = undefined;
        if (event.text) {
          if (separateReasoning && turn.reasoningText && !turn.reasoningText.endsWith("\n\n")) turn.reasoningText += "\n\n";
          turn.reasoningText += event.text;
          appendTextSegment(turn, "reasoning", event.text);
          separateReasoning = false;
        }
        break;
      }
      case "tool-start": {
        separateReasoning = true;
        const turn = ensureTurn(event.sequence);
        turn.retry = undefined;
        const id = event.call.id ?? `tool-${event.sequence}`;
        const existing = tools.find(id, turn);
        if (existing) {
          existing.name = event.call.name;
          existing.arguments = event.call.arguments;
          tools.appendSegment(turn, id);
        } else {
          tools.add(turn, {
            id,
            name: event.call.name,
            arguments: event.call.arguments,
            isRunning: true,
          });
        }
        break;
      }
      case "tool-result": {
        const turn = ensureTurn(event.sequence);
        const tool = event.call.id
          ? tools.find(event.call.id)
          : turn.toolCalls.find(
              (candidate) => candidate.name === event.call.name && candidate.isRunning,
            );
        if (tool) {
          tool.result = event.result;
          tool.isRunning = false;
        } else {
          // A retained journal may start after tool-start; retain its full output.
          tools.add(turn, {
            id: event.call.id ?? `tool-${event.sequence}`,
            name: event.call.name,
            arguments: event.call.arguments,
            result: event.result,
            isRunning: false,
          });
        }
        break;
      }
      case "usage": {
        ensureTurn(event.sequence).usage = event.usage;
        break;
      }
      case "notice": {
        ensureTurn(event.sequence).notices.push(event.text);
        break;
      }
      case "retry": {
        const turn = ensureTurn(event.sequence);
        if (!turn.isComplete) turn.retry = { reason: event.retry.reason, attempt: event.retry.attempt, maxAttempts: event.retry.maxAttempts, resumeAt: Date.parse(event.occurredAt) + event.retry.delayMs };
        break;
      }
      case "decision": {
        const turn = ensureTurn(event.sequence);
        const existing = latestDecision.get(event.decision.id);
        if (existing?.turn === turn) Object.assign(existing.decision, event.decision);
        else {
          const decision = { ...event.decision, resolved: false };
          turn.decisions.push(decision);
          latestDecision.set(decision.id, { turn, decision });
        }
        break;
      }
      case "decision-resolved": {
        const decision = latestDecision.get(event.decisionId)?.decision;
        if (decision) {
          decision.resolved = true;
          decision.approved = event.approved;
        }
        break;
      }
      case "turn-complete": {
        ensureTurn(event.sequence).endedAt = event.occurredAt;
        applyOutcome(ensureTurn(event.sequence), event);
        break;
      }
      case "error": {
        const turn = ensureTurn(event.sequence);
        if (turn.error === undefined) turn.error = event.message;
        break;
      }
      case "compaction": {
        ensureTurn(event.sequence).compacted = true;
        break;
      }
      // Worker, queue, state and harness events have separate views.
    }
  }

  reconcileStatus(turns, status ?? eventStatus);
  return turns;
}

// Join a retained partial stream to already committed text without replaying the
// overlapping suffix. The prefix table keeps this linear for large responses.
function appendStreamedText(committed: string, streamed: string): string {
  if (!streamed || committed.startsWith(streamed) || committed.endsWith(streamed)) return committed;
  if (!committed || streamed.startsWith(committed)) return streamed;
  const prefixes = new Uint32Array(streamed.length);
  for (let index = 1, matched = 0; index < streamed.length; index++) {
    while (matched > 0 && streamed[index] !== streamed[matched])
      matched = prefixes[matched - 1];
    if (streamed[index] === streamed[matched]) matched++;
    prefixes[index] = matched;
  }
  let overlap = 0;
  for (let index = 0; index < committed.length; index++) {
    while (overlap > 0 && (overlap === streamed.length || committed[index] !== streamed[overlap]))
      overlap = prefixes[overlap - 1];
    if (committed[index] === streamed[overlap]) overlap++;
  }
  return committed + streamed.slice(overlap);
}

function matchTools(saved: ToolCallState[], incoming: ToolCallState[]) {
  const matches = new Map<ToolCallState, ToolCallState>();
  if (!incoming.length || !saved.length) return matches;
  const byId = new Map(saved.map(tool => [tool.id, tool]));
  const fallbackNames = new Set<string>();
  for (const tool of incoming) {
    const exact = byId.get(tool.id);
    if (exact) matches.set(tool, exact);
    else fallbackNames.add(tool.name);
  }
  if (!fallbackNames.size) return matches;

  // Reserve exact matches before consuming the newest remaining occurrence.
  const reserved = new Set(matches.values());
  const byName = new Map<string, Map<string | undefined, ToolCallState[]>>();
  for (const tool of saved) {
    if (reserved.has(tool) || !fallbackNames.has(tool.name)) continue;
    let byArgs = byName.get(tool.name);
    if (!byArgs) byName.set(tool.name, byArgs = new Map());
    const key = JSON.stringify(tool.arguments);
    const calls = byArgs.get(key) ?? [];
    calls.push(tool);
    byArgs.set(key, calls);
  }
  for (let i = incoming.length - 1; i >= 0; i--) {
    const tool = incoming[i];
    if (matches.has(tool)) continue;
    const match = byName.get(tool.name)?.get(JSON.stringify(tool.arguments))?.pop();
    if (match) matches.set(tool, match);
  }
  return matches;
}

function mergeTurnSegments(turn: ReducedTurn, entry: ReducedTurn, matchedTools: Map<ToolCallState, ToolCallState>) {
  mergeToolAndTextSegments(turn, entry, matchedTools);
}

function mergeToolAndTextSegments(turn: ReducedTurn, entry: ReducedTurn, matchedTools: Map<ToolCallState, ToolCallState>) {
  const canonicalIds = new Map(entry.toolCalls.map(tool => [tool.id, matchedTools.get(tool)?.id ?? tool.id]));
  const incoming: TurnSegment[] = (entry.segments ?? []).map(segment => segment.type === "tools"
    ? { type: "tools", toolIds: segment.toolIds.map(id => canonicalIds.get(id) ?? id) }
    : { ...segment });
  const segments = turn.segments ??= [];
  const incomingIds = new Set(incoming.flatMap(segment => segment.type === "tools" ? segment.toolIds : []));
  const savedIds = segments.flatMap(segment => segment.type === "tools" ? segment.toolIds : []);
  // Some providers emit tool events but no assistant deltas. Their turn-complete
  // aggregate has no chronological boundaries; committed native messages do.
  const nativeTextAgrees = alignAssistantSegments(segments, entry.assistantText);
  // A journal retaining the operator's turn start is the complete chronology.
  // A partial journal instead updates its anchored suffix in committed history.
  if (!nativeTextAgrees && !entry.id.startsWith("leading-") && savedIds.every(id => incomingIds.has(id)) && entry.assistantText.startsWith(turn.assistantText)) {
    turn.segments = incoming;
    return;
  }
  type Group = { segment: Extract<TurnSegment, { type: "tools" }>; index: number };
  const groups = new Map<string, Group>();
  const indexGroup = (segment: TurnSegment, index: number) => {
    if (segment.type !== "tools") return;
    const group = { segment, index };
    for (const id of segment.toolIds) groups.set(id, group);
  };
  segments.forEach(indexGroup);
  let cursor = entry.id.startsWith("leading-") && !savedIds.some(id => incomingIds.has(id)) ? segments.length : 0;

  // One incoming batch may span several saved groups. Text stops at the first,
  // while the batch itself resumes after the last.
  const anchorFor = (ids: string[], edge: "first" | "last") => {
    let anchor: Group | undefined;
    for (const id of ids) {
      const group = groups.get(id);
      if (!group) continue;
      // Insertions only move groups to the right. Refresh shifted positions on demand.
      if (segments[group.index] !== group.segment) group.index = segments.indexOf(group.segment, group.index + 1);
      if (!anchor || (edge === "first" ? group.index < anchor.index : group.index > anchor.index)) anchor = group;
    }
    return anchor;
  };
  let nextToolIndex = 0;
  for (let index = 0; index < incoming.length; index++) {
    const segment = incoming[index];
    if (segment.type === "tools") {
      const anchor = anchorFor(segment.toolIds, "last");
      if (anchor) {
        for (const id of segment.toolIds) {
          if (groups.has(id)) continue;
          anchor.segment.toolIds.push(id);
          groups.set(id, anchor);
        }
        cursor = anchor.index + 1;
      } else {
        segments.splice(cursor, 0, segment);
        indexGroup(segment, cursor);
        cursor++;
      }
      continue;
    }
    if (nativeTextAgrees && segment.type === "assistant") {
      for (let i = cursor; i < segments.length; i++) {
        const saved = segments[i];
        if (saved.type === "assistant" && saved.text.includes(segment.text)) {
          cursor = i + 1;
          break;
        }
      }
      continue;
    }
    if (nextToolIndex <= index) {
      nextToolIndex = index + 1;
      while (nextToolIndex < incoming.length && incoming[nextToolIndex].type !== "tools") nextToolIndex++;
    }
    const nextTools = incoming[nextToolIndex];
    const nextAnchor = nextTools?.type === "tools" ? anchorFor(nextTools.toolIds, "first") : undefined;
    const end = nextAnchor && nextAnchor.index >= cursor ? nextAnchor.index : segments.length;
    let match = -1;
    for (let candidate = cursor; candidate < end; candidate++) {
      const saved = segments[candidate];
      if (saved.type !== segment.type) continue;
      const merged = appendStreamedText(saved.text, segment.text);
      if (merged.length < saved.text.length + segment.text.length) { match = candidate; break; }
    }
    if (match >= 0) {
      const saved = segments[match];
      if (saved.type === "assistant" || saved.type === "reasoning") saved.text = appendStreamedText(saved.text, segment.text);
      cursor = match + 1;
    } else if (segment.type === "reasoning" && !nextTools) {
      // Thinking that no tool follows came before the closing answer. Dropping it after that answer would
      // push the answer into the collapsed work log, so it goes ahead of the committed trailing reply.
      let trailing = segments.length;
      while (trailing > 0 && segments[trailing - 1].type === "assistant") trailing--;
      const at = Math.min(cursor, trailing);
      segments.splice(at, 0, segment);
      cursor = at + 1;
    } else {
      segments.splice(cursor++, 0, segment);
    }
  }
}

export function reduceConversation(snapshot: ConsoleSessionSnapshot): ReducedTurn[] {
  const turns: ReducedTurn[] = [];
  const tools = new ReplayTools();
  let current: ReducedTurn | undefined;
  const ensureTurn = (index: number) => {
    if (!current) {
      current = createTurn(`leading-message-${index}`, "", index);
      turns.push(current);
    }
    return current;
  };

  for (let index = 0; index < snapshot.messages.length; index++) {
    const message = snapshot.messages[index];
    let text = "";
    let hasText = false;
    for (const block of message.content) {
      if (block.type === "text") {
        hasText = true;
        text += block.text;
      }
    }
    // Tool results are carried in user-role messages, but are not user input.
    if (message.role === "user" && (hasText || message.content.some(block => block.type === "image"))) {
      if (current) completeTurn(current);
      current = createTurn(`message-${index}`, text, index);
      if (message.author) current.user.author = message.author;
      current.user.attachments = message.content.flatMap(block => block.type === "image" ? [{ kind: "image" as const, value: `data:${block.mediaType};base64,${block.data}`, name: block.name }] : []);
      turns.push(current);
    } else if (message.role === "assistant" && hasText) {
      ensureTurn(index).assistantText += text;
    }
    for (const block of message.content) {
      if (message.role === "assistant" && block.type === "text") {
        appendTextSegment(ensureTurn(index), "assistant", block.text);
      } else if (block.type === "tool_use") {
        const turn = ensureTurn(index);
        const tool = tools.find(block.id, turn);
        if (tool) {
          tool.name = block.name;
          tool.arguments = block.input;
        } else {
          tools.add(turn, {
            id: block.id,
            name: block.name,
            arguments: block.input,
            isRunning: false,
            queued: true,
          });
        }
      } else if (block.type === "tool_result") {
        const result = block.is_error ? { content: block.content, is_error: true } : block.content;
        const tool = tools.find(block.tool_use_id);
        if (tool) {
          tool.result = result;
          tool.isRunning = false;
          tool.queued = false;
        } else {
          tools.add(ensureTurn(index), {
            id: block.tool_use_id,
            name: block.tool_use_id,
            arguments: null,
            result,
            isRunning: false,
          });
        }
      }
    }
  }

  const journal = reduceTurns(snapshot.events, snapshot.session.status);
  if (turns.length === 0) {
    turns.push(...journal);
  } else {
    const matches = new Map<ReducedTurn, ReducedTurn>();
    const toolTurns = new Map<string, ReducedTurn>();
    const positions = new Map<string, number[]>();
    for (const [index, turn] of turns.entries()) {
      for (const tool of turn.toolCalls) toolTurns.set(tool.id, turn);
      if (!journal.length || turn.id.startsWith("leading-")) continue;
      const indices = positions.get(turn.user.text);
      if (indices) indices.push(index);
      else positions.set(turn.user.text, [index]);
    }
    let before = turns.length;
    // Match newest first so repeated user prompts still align with their turn.
    for (let index = journal.length - 1; index >= 0; index--) {
      const entry = journal[index];
      if (!entry.id.startsWith("leading-")) {
        // A prompt received after the message snapshot is a new turn, even if its text repeats.
        if (snapshot.messagesCursor !== undefined && entry.user.sequence > snapshot.messagesCursor) continue;
        // The boundary only moves backwards, so skipped positions can never match later.
        const indices = positions.get(entry.user.text);
        while (indices?.length && indices[indices.length - 1] >= before) indices.pop();
        const candidate = indices?.pop();
        if (candidate !== undefined) {
          matches.set(entry, turns[candidate]);
          before = candidate;
        }
      }
      if (!matches.has(entry)) {
        for (const tool of entry.toolCalls) {
          const turn = toolTurns.get(tool.id);
          if (turn) {
            matches.set(entry, turn);
            break;
          }
        }
      }
    }
    for (let index = 0; index < journal.length; index++) {
      const entry = journal[index];
      if (matches.has(entry) || !entry.id.startsWith("leading-")) continue;
      let nextTurn: ReducedTurn | undefined;
      for (let next = index + 1; next < journal.length && !nextTurn; next++)
        nextTurn = matches.get(journal[next]);
      const nextIndex = nextTurn ? turns.indexOf(nextTurn) : turns.length;
      if (nextIndex === 0) {
        turns.unshift(entry);
        matches.set(entry, entry);
      } else {
        matches.set(entry, turns[nextIndex - 1]);
      }
    }
    // The messages come from the last full snapshot while the journal keeps moving. A prompt the journal has
    // that is newer than every matched turn is a turn the messages have not caught up with: show it, never drop it.
    let lastMatched = -1;
    journal.forEach((entry, index) => { if (matches.has(entry)) lastMatched = index; });
    for (let index = lastMatched + 1; index < journal.length; index++) {
      const entry = journal[index];
      if (matches.has(entry) || entry.id.startsWith("leading-")) continue;
      turns.push(entry);
      matches.set(entry, entry);
    }
    for (const entry of journal) {
      const turn = matches.get(entry);
      if (!turn || turn === entry) continue;
      if (!entry.id.startsWith("leading-")) {
        turn.id = entry.id;
        turn.user.sequence = entry.user.sequence;
        if (entry.user.author) turn.user.author = entry.user.author;
        if (entry.user.attachments) turn.user.attachments = entry.user.attachments;
      }
      turn.startedAt = entry.startedAt ?? turn.startedAt;
      turn.endedAt = entry.endedAt ?? turn.endedAt;
      turn.reasoningText += entry.reasoningText;
      turn.notices.push(...entry.notices);
      if (entry.usage) turn.usage = entry.usage;
      turn.retry = entry.retry;
      if (entry.error !== undefined) turn.error = entry.error;
      const byId = entry.decisions.length && turn.decisions.length
        ? new Map(turn.decisions.map(item => [item.id, item])) : undefined;
      for (const decision of entry.decisions) {
        const existing = byId?.get(decision.id);
        if (existing) Object.assign(existing, decision);
        else turn.decisions.push(decision);
      }
      // Native history uses provider call IDs; live events may use gateway IDs.
      // Match occurrences one-to-one, newest first for a truncated event journal.
      // Never collapse repeated calls within either source.
      const matchedTools = matchTools(turn.toolCalls, entry.toolCalls);
      for (const tool of entry.toolCalls) {
        const existing = matchedTools.get(tool);
        if (existing) {
          existing.name = tool.name;
          existing.arguments = tool.arguments;
          if (tool.result !== undefined) existing.result = tool.result;
          existing.isRunning = existing.result === undefined && tool.isRunning;
          existing.queued = false;
        } else {
          turn.toolCalls.push(tool);
        }
      }
      mergeTurnSegments(turn, entry, matchedTools);
      if (entry.compacted) turn.compacted = true;
      if (entry.stopReason !== undefined) {
        if (!(entry.stopReason === "cancelled" && !entry.assistantText && turn.assistantText)) {
          reconcileAssistantSegments(turn, entry.assistantText);
          turn.assistantText = entry.assistantText;
        }
        turn.budget = entry.budget;
        turn.stopReason = entry.stopReason;
        turn.outputCap = entry.outputCap;
        completeTurn(turn);
      } else if (!turn.isComplete) {
        turn.assistantText = appendStreamedText(turn.assistantText, entry.assistantText);
      }
    }
  }

  current = turns[turns.length - 1];
  if (snapshot.lastOutcome) {
    if (!current) {
      current = createTurn(`leading-outcome-${snapshot.cursor}`, "", snapshot.cursor);
      turns.push(current);
    }
    applyOutcome(current, snapshot.lastOutcome);
  }
  if (snapshot.pendingDecisions.length) {
    const latest = new Map<string, DecisionState>();
    for (const turn of turns) {
      for (const decision of turn.decisions) latest.set(decision.id, decision);
    }
    for (const pending of snapshot.pendingDecisions) {
      const decision = latest.get(pending.id);
      if (decision) Object.assign(decision, pending, { resolved: false, approved: undefined });
      else {
        if (!current) {
          current = createTurn(`leading-decision-${snapshot.cursor}`, "", snapshot.cursor);
          turns.push(current);
        }
        const added = { ...pending, resolved: false };
        current.decisions.push(added);
        latest.set(added.id, added);
      }
    }
  }
  reconcileStatus(turns, snapshot.session.status);
  return turns;
}
