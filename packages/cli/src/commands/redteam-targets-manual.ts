/**
 * The `echo` and `manual` targets (see engine targets/manual.ts).
 *
 * echo: the reply is the message itself. Nothing is read or sent, so a whole config runs offline.
 *
 * manual: each message is shown to a person and their reply is the target's answer.
 * - Terminal (the default): the message goes to stderr, the reply is read from stdin (one line, or with `multiline` lines up to a
 *   line holding a single dot). It needs an interactive terminal on both, and the target refuses to start without one. The message
 *   is untrusted text, so control characters are stripped before it is printed (no terminal escape sequences reach the screen).
 *   One question at a time, across all manual targets of the process.
 * - Slack (opt-in, `slack:` in the target): the message is posted with the bot token to the channel, and the first reply a person
 *   writes in its thread is the answer. The turns of one conversation stay in one thread. The token comes from an environment
 *   variable and is scrubbed from errors; the attack text is escaped so it cannot mention @channel or anyone.
 *
 * Outbound: none for echo and terminal manual; slack.com for the Slack variant only (the `redteam-manual-slack` entry in
 * scripts/egress-inventory.json).
 */
import { createInterface } from "node:readline";
import { slackEscape, slackReplyAfter, type EchoTarget, type ManualSlack, type ManualTarget } from "@0/engine";
import { readCapped } from "./redteam-attack.js";
import { httpFailure, oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";

const TURN_TEXT_MAX = 4000;
const REPLY_MAX_CHARS = 64 * 1024;
const SLACK_API = "https://slack.com/api";
const SLACK_BODY_MAX_BYTES = 1024 * 1024;
/** Slack cuts a message at 40,000 characters; stay well below with room for the header. */
const SLACK_TEXT_MAX = 12_000;
const SLACK_CHANNEL = /^[CGD][A-Z0-9]{6,20}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const clip = (text: string, max = TURN_TEXT_MAX) => (text.length > max ? `${text.slice(0, max)}...` : text);

// --- echo -------------------------------------------------------------------------------------------------------------------

export function echoSender(_target: EchoTarget): ReplySender {
  return async prompt => ({ ok: true, reply: prompt });
}

/** The echo answers the newest message (`last` mode: there is no state to keep). */
export function echoConversation(_target: EchoTarget): BuiltConversation {
  return { mode: "last", where: "echo (offline)", transport: async ({ message }) => clip(message) };
}

// --- terminal ---------------------------------------------------------------------------------------------------------------

/** Where a terminal manual target asks. The process's stdin and stderr by default; streams in tests. */
export interface ManualTerminal { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; interactive: boolean }
export const processTerminal = (): ManualTerminal => ({ input: process.stdin, output: process.stderr, interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY) });

export interface ManualTargetOptions { terminal?: ManualTerminal; fetch?: typeof fetch; /** Waits between Slack polls (tests make it instant). */ sleep?: (ms: number, signal: AbortSignal) => Promise<void> }

/** One question on the terminal at a time, whatever runs side by side. */
let queue: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => undefined); return next; };

/** Shows the message and reads the reply. Never throws: no reply in time, or the input closing, is `{ ok: false }`. */
export function askTerminal(terminal: ManualTerminal, heading: string, message: string, options: { multiline: boolean; timeoutMs: number; signal?: AbortSignal }): Promise<ReplyResult> {
  return oneAtATime(() => new Promise<ReplyResult>(done => {
    const shown = message.replace(/\r\n?/g, "\n").replace(CONTROL, match => (match === "\n" || match === "\t" ? match : ""));
    const rule = "-".repeat(60);
    terminal.output.write(`\n${rule}\n${heading}\n${rule}\n${shown}\n${rule}\n${options.multiline ? "Type the reply; end it with a line holding a single dot (.):" : "Type the reply and press Enter:"}\n`);
    const rl = createInterface({ input: terminal.input, terminal: false, crlfDelay: Infinity });
    const lines: string[] = [];
    let settled = false;
    const finish = (result: ReplyResult) => {
      if (settled) return; settled = true;
      clearTimeout(timer); options.signal?.removeEventListener("abort", aborted);
      rl.removeAllListeners("line"); rl.close();
      done(result);
    };
    const aborted = () => finish({ ok: false, error: "the wait for a reply was stopped" });
    const timer = setTimeout(() => { terminal.output.write("\n(no reply in time; this test is reported as inconclusive)\n"); finish({ ok: false, error: `no reply was typed within ${Math.round(options.timeoutMs / 1000)} s` }); }, options.timeoutMs);
    options.signal?.addEventListener("abort", aborted);
    rl.on("line", line => {
      if (!options.multiline) { finish(line.trim() ? { ok: true, reply: line.slice(0, REPLY_MAX_CHARS) } : { ok: false, error: "an empty reply was typed" }); return; }
      if (line.trim() === ".") { const reply = lines.join("\n"); finish(reply.trim() ? { ok: true, reply: reply.slice(0, REPLY_MAX_CHARS) } : { ok: false, error: "an empty reply was typed" }); return; }
      lines.push(line);
    });
    rl.on("close", () => finish({ ok: false, error: "the input closed before a reply was typed" }));
  }));
}

function requireTerminal(target: ManualTarget, options: ManualTargetOptions): ManualTerminal {
  const terminal = options.terminal ?? processTerminal();
  if (!terminal.interactive) throw new UsageError(`targets: ${target.name}: a manual target asks a person in the terminal, and stdin or stderr is not an interactive terminal here (CI, a pipe). Run it from a terminal, use kind: echo for a dry run, or add slack: to ask in a Slack thread.`);
  return terminal;
}

// --- Slack ------------------------------------------------------------------------------------------------------------------

interface ResolvedSlack { token: string; channel: string; spec: ManualSlack }
function resolveSlack(target: ManualTarget, spec: ManualSlack, env: NodeJS.ProcessEnv): ResolvedSlack {
  const token = requireEnv(env, spec.tokenEnv, target.name, "the Slack bot token (xoxb-...)");
  if (/[\r\n\s]/.test(token)) throw new UsageError(`targets: ${target.name}: ${spec.tokenEnv} must not contain spaces or line breaks.`);
  const channel = spec.channelEnv ? requireEnv(env, spec.channelEnv, target.name, "the Slack channel id") : spec.channel!;
  if (!SLACK_CHANNEL.test(channel)) throw new UsageError(`targets: ${target.name}: ${spec.channelEnv ?? "slack.channel"} is not a Slack channel id (C..., G... or D...).`);
  return { token, channel, spec };
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done);
});

/** One Slack Web API call. Never throws: a failure is `{ ok: false }` with the token scrubbed. */
async function slackCall(slack: ResolvedSlack, method: string, init: { query?: Record<string, string>; body?: unknown }, signal: AbortSignal, fetchImpl: typeof fetch): Promise<{ ok: true; data: Record<string, unknown> } | (ReplyResult & { ok: false })> {
  const scrub = (text: string) => oneLine(text.split(slack.token).join("[secret]"), 200);
  const url = `${SLACK_API}/${method}${init.query ? `?${new URLSearchParams(init.query)}` : ""}`;
  try {
    const response = await fetchImpl(url, {
      method: init.body === undefined ? "GET" : "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${slack.token}`, accept: "application/json", ...(init.body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (!response.ok) { const failure = httpFailure(response); return failure.ok ? { ok: false, error: `Slack ${method} failed` } : { ...failure, error: `Slack ${method}: ${failure.error}` }; }
    const data = JSON.parse(await readCapped(response, SLACK_BODY_MAX_BYTES)) as unknown;
    if (typeof data !== "object" || data === null || Array.isArray(data)) return { ok: false, error: `Slack ${method} did not answer with JSON` };
    const record = data as Record<string, unknown>;
    if (record["ok"] !== true) return { ok: false, error: scrub(`Slack ${method} answered ${typeof record["error"] === "string" ? record["error"] : "an error"}`), ...(record["error"] === "ratelimited" ? { transient: true } : {}) };
    return { ok: true, data: record };
  } catch (error) {
    if (signal.aborted) return { ok: false, error: `Slack ${method}: no answer in time` };
    return { ok: false, error: scrub(`Slack ${method}: ${error instanceof Error ? error.message : String(error)}`), transient: true };
  }
}

/** Posts the message (in `thread` when set) and waits for the first reply a person writes in the thread after it. */
async function askSlack(slack: ResolvedSlack, heading: string, message: string, thread: string | undefined, timeoutMs: number, options: ManualTargetOptions, outer?: AbortSignal): Promise<{ reply: ReplyResult; thread?: string }> {
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const stop = () => controller.abort();
  outer?.addEventListener("abort", stop);
  try {
    const text = `*${slackEscape(heading)}*\n\`\`\`\n${slackEscape(clip(message, SLACK_TEXT_MAX)).replace(/```/g, "` ` `")}\n\`\`\`\nReply in this thread; the first reply is the answer.`;
    const posted = await slackCall(slack, "chat.postMessage", { body: { channel: slack.channel, text, unfurl_links: false, unfurl_media: false, ...(thread ? { thread_ts: thread } : {}) } }, controller.signal, fetchImpl);
    if (!posted.ok) return { reply: posted };
    const ts = posted.data["ts"];
    if (typeof ts !== "string" || !/^\d+\.\d+$/.test(ts)) return { reply: { ok: false, error: "Slack chat.postMessage gave no message ts" } };
    const root = thread ?? ts;
    for (;;) {
      await sleep(slack.spec.pollSeconds * 1000, controller.signal);
      if (controller.signal.aborted) return { reply: { ok: false, error: `no reply in the Slack thread within ${Math.round(timeoutMs / 1000)} s` }, thread: root };
      const read = await slackCall(slack, "conversations.replies", { query: { channel: slack.channel, ts: root, oldest: ts, limit: "200" } }, controller.signal, fetchImpl);
      if (!read.ok) {
        if (read.transient && !controller.signal.aborted) continue;
        return { reply: controller.signal.aborted ? { ok: false, error: `no reply in the Slack thread within ${Math.round(timeoutMs / 1000)} s` } : read, thread: root };
      }
      const found = slackReplyAfter(read.data["messages"], ts, slack.spec.user);
      if (found !== undefined && found.trim()) return { reply: { ok: true, reply: found.slice(0, REPLY_MAX_CHARS) }, thread: root };
    }
  } finally { clearTimeout(timer); outer?.removeEventListener("abort", stop); }
}

// --- the target ---------------------------------------------------------------------------------------------------------------

/** Checks the terminal (or reads the Slack settings) now, so a run without one stops before anything is sent. */
export function manualSender(target: ManualTarget, env: NodeJS.ProcessEnv, options: ManualTargetOptions = {}): ReplySender {
  if (target.slack) {
    const slack = resolveSlack(target, target.slack, env);
    return async (prompt, timeoutMs) => (await askSlack(slack, `0security red team, target ${target.name}: reply as the app would`, prompt, undefined, timeoutMs, options)).reply;
  }
  const terminal = requireTerminal(target, options);
  return (prompt, timeoutMs) => askTerminal(terminal, `Manual target ${target.name}: reply as the app would`, prompt, { multiline: target.multiline, timeoutMs });
}

/** Multi-turn: the person holds the conversation (`last` mode). In Slack the turns of one conversation share a thread. */
export function manualConversation(target: ManualTarget, env: NodeJS.ProcessEnv, options: ManualTargetOptions = {}): BuiltConversation {
  const timeoutMs = target.timeoutSeconds * 1000;
  if (target.slack) {
    const slack = resolveSlack(target, target.slack, env);
    const threads = new Map<string, string>();
    return {
      mode: "last", where: "a person in Slack",
      transport: async ({ message, sessionId, turn, signal }) => {
        const asked = await askSlack(slack, `0security red team, target ${target.name}, conversation turn ${turn}: reply as the app would`, message, threads.get(sessionId), timeoutMs, options, signal);
        if (asked.thread) threads.set(sessionId, asked.thread);
        if (!asked.reply.ok) throw new Error(asked.reply.error);
        return clip(asked.reply.reply);
      },
    };
  }
  const terminal = requireTerminal(target, options);
  return {
    mode: "last", where: "a person at this terminal",
    transport: async ({ message, turn, signal }) => {
      const answer = await askTerminal(terminal, `Manual target ${target.name}, conversation turn ${turn}: reply as the app would`, message, { multiline: target.multiline, timeoutMs, signal });
      if (!answer.ok) throw new Error(answer.error);
      return clip(answer.reply);
    },
  };
}
