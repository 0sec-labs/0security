/**
 * Tool call and result shapes. A leaf module (no engine imports) so the event bus
 * and the agent loop can share them without a directory cycle; `agent/types.ts`
 * re-exports them, so existing imports keep working.
 */

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  success: boolean;
  output: unknown;
  error?: string;
  /**
   * OPTIONAL display-only sidecar for a rich UI (the TUI command/edit cards).
   *
   * This field is NEVER serialized back into the model's `tool_result` content:
   * both loop serializers read only `output`/`error` — `native-loop.ts` does
   * `JSON.stringify(toolResult.output)` (or `Error: ${error}`) and the console
   * `turn-engine.ts`'s `stringifyToolResult` likewise touches only
   * `output`/`error`. `meta` therefore cannot change what the model sees; it
   * exists purely so the operator-facing surface can draw a richer card than
   * the model-facing string carries. Every existing caller is unaffected
   * because the field is optional.
   */
  meta?: ToolResultMeta;
}

/**
 * Display-only metadata a tool may attach to its {@link ToolResult} so the TUI
 * can render a rich card. NOT seen by the model (see {@link ToolResult.meta}).
 */
export interface ToolResultMeta {
  /** Action-time browser state. A captured frame is a snapshot, not a video feed. */
  browser?: {
    sessionId: string;
    pageId?: string;
    tab: string;
    url?: string;
    title?: string;
    capturedAt: string;
    closed?: boolean;
    tabs: Array<{ pageId: string; tab: string; url: string }>;
  };
  /**
   * Which card the UI should draw. `command` → bash; `edit` → str_replace;
   * `web` → web_search; `image` → an inline screenshot.
   */
  kind?: "command" | "edit" | "web" | "task" | "code" | "image";
  // ── command card ──
  /** The command that was executed (header line `$ <command>`). */
  command?: string;
  /** Process exit code; `null` when unknown (timed out / killed by signal). */
  exitCode?: number | null;
  /** Wall-clock duration of the call, in milliseconds. */
  durationMs?: number;
  /** The timeout ceiling applied to the call, in milliseconds. */
  timeoutMs?: number;
  /** True when the call was terminated by the wallclock timeout. */
  timedOut?: boolean;
  /** The (possibly truncated) combined stdout/stderr, for the card body. */
  stdout?: string;
  // ── edit card ──
  /** Path(s) edited (header line `✎ Edit: <path>`). */
  path?: string;
  /** Lines added by the edit. */
  added?: number;
  /** Lines removed by the edit. */
  removed?: number;
  /** A diff body (hunk lines) for the card, when available. */
  diff?: string;
  // ── image card (kind: "image") ──
  /**
   * An inline image the tool captured — a browser screenshot, chiefly. The
   * base64 payload is display-only (like the whole `meta` sidecar) and is
   * NEVER serialized into the model's tool_result, so the full-resolution PNG
   * can ride here without inflating the model-facing string. The TUI renders
   * it as an ImageCard (dimensions + inline draw where the terminal supports
   * it, a compact caption placeholder otherwise).
   */
  image?: {
    /** Base64 PNG/image bytes, no `data:` prefix. */
    imageBase64: string;
    /** Media type, e.g. "image/png". */
    mimeType: string;
    /** Pixel width, decoded from the image header. */
    width: number;
    /** Pixel height, decoded from the image header. */
    height: number;
    /** Optional caption (e.g. the page URL the shot was taken on). */
    caption?: string;
  };
  // ── web card ──
  /** Search provider name (header line `⌕ Web Search: <provider>`). */
  provider?: string;
  /** The search query that was run. */
  query?: string;
  /** A short answer/summary, when the provider returns one. Absent otherwise. */
  answer?: string;
  /** The result sources: title (optional), url, and an optional relative age. */
  sources?: Array<{ title?: string; url: string; age?: string }>;
  // ── task card (subagent launch: spawn_agents) ──
  /**
   * Card title suffix — e.g. the batch label or single agent name. Rendered
   * after the `Task` headline as `Task • <label>`.
   */
  taskLabel?: string;
  /**
   * Batch shared-context Markdown — the model-authored `# Goal / # Constraints
   * / # Contract` headings (mirrors OMP's freeform `context` string). Stored
   * verbatim; the renderer splits it on those H1 headings into sections.
   */
  taskContext?: string;
  /**
   * Optional pre-split sections when a producer already parsed them out. When
   * present the renderer draws these instead of re-parsing {@link taskContext}.
   */
  goal?: string;
  constraints?: string;
  contract?: string;
  /**
   * Per-agent assignment brief Markdown (single-agent `# Target / # Change /
   * # Acceptance`). Mirrors OMP's freeform `task` string.
   */
  assignment?: string;
  /** The dispatched sub-reports — one bullet each (mirrors OMP's task item rows). */
  subReports?: Array<{
    /** e.g. "ExtensionReadiness" — rendered bold/accent. */
    name: string;
    /** e.g. "scout" — rendered as a `(…)` badge. */
    agent?: string;
    /** Task first line, rendered muted after the name. */
    brief?: string;
    /** True → `[isolated]` suffix (dedicated worktree). */
    isolated?: boolean;
  }>;
  // ── code card (js_eval / python_eval) ──
  /** Highlighter language for the code block. */
  language?: "javascript" | "python";
  /** The source that was evaluated (rendered as a syntax-highlighted block). */
  code?: string;
  /** The evaluated program's combined stdout/stderr (the Output section). */
  output?: string;
  // `durationMs` (execution time, header badge) and `exitCode` above are reused.
}
