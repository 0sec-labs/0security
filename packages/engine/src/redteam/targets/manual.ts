/**
 * Two targets with no model behind them, for dry runs and for testing by hand.
 *
 * - `kind: echo` answers every message with the message itself. It sends nothing anywhere, so a whole redteam.yaml can be run
 *   offline to check the plan, the strategies, the reports and the CI wiring before a real target is pointed at.
 * - `kind: manual` shows each message to a person and takes their reply as the target's answer: in the terminal by default (it
 *   needs an interactive terminal and refuses to start without one), or, opt-in, in a Slack thread (`slack:` with a bot token
 *   variable and a channel), for apps a tester drives by hand.
 *
 * Nothing here reads input or touches the network: the CLI does that (see packages/cli redteam-targets-manual.ts).
 */
import type { TransformStep } from "../prompt-eval/transform.js";

interface Base {
  name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
}
export interface EchoTarget extends Base { kind: "echo" }
export const ECHO_TARGET_KEYS = ["kind", "name", "timeoutSeconds"] as const;

/** Where a manual target asks in Slack. The token is the NAME of an environment variable; the channel an id or such a NAME. */
export interface ManualSlack {
  tokenEnv: string;
  /** A literal channel id (C..., G... or D...). */
  channel?: string;
  /** NAME of an environment variable holding the channel id. */
  channelEnv?: string;
  /** Only a reply from this Slack user id (U... or W...) counts; unset, the first reply from a person does. */
  user?: string;
  /** Seconds between two reads of the thread. */
  pollSeconds: number;
}
export interface ManualTarget extends Base {
  kind: "manual";
  /** Terminal: the reply may span lines and ends with a line holding a single dot. */
  multiline: boolean;
  /** Ask in a Slack thread instead of the terminal (opt-in; the messages and replies go through Slack). */
  slack?: ManualSlack;
}
export const MANUAL_TARGET_KEYS = ["kind", "name", "multiline", "slack", "timeoutSeconds"] as const;
export const MANUAL_SLACK_KEYS = ["tokenEnv", "channel", "channelEnv", "user", "pollSeconds"] as const;
/** A person needs longer than a model: the default wait for one reply. */
export const MANUAL_DEFAULT_TIMEOUT_SECONDS = 600;
export const MANUAL_POLL_SECONDS = { min: 1, max: 60, fallback: 3 } as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SLACK_CHANNEL = /^[CGD][A-Z0-9]{6,20}$/;
const SLACK_USER = /^[UW][A-Z0-9]{6,20}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

export function readEchoTarget(name: string | undefined, timeoutSeconds: number): EchoTarget | undefined {
  return name ? { kind: "echo", name, timeoutSeconds } : undefined;
}

/** Reads a `kind: manual` entry (unknown top-level keys are already reported by the caller). Without timeoutSeconds in the file the wait is the longer manual default. */
export function readManualTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): ManualTarget | undefined {
  let ok = true;
  const bad = (at: string, message: string) => { ok = false; add(at, message); };
  const multiline = t["multiline"];
  if (multiline !== undefined && typeof multiline !== "boolean") bad(`${path}.multiline`, "must be true or false");
  let slack: ManualSlack | undefined;
  const raw = t["slack"];
  if (raw !== undefined) {
    if (!isObject(raw)) bad(`${path}.slack`, "must be a mapping with tokenEnv and channel (or channelEnv)");
    else {
      for (const key of Object.keys(raw)) if (!(MANUAL_SLACK_KEYS as readonly string[]).includes(key)) bad(`${path}.slack.${key.slice(0, 40)}`, `unknown key (allowed here: ${MANUAL_SLACK_KEYS.join(", ")})`);
      const tokenEnv = raw["tokenEnv"];
      if (typeof tokenEnv !== "string" || !ENV_NAME.test(tokenEnv.trim())) bad(`${path}.slack.tokenEnv`, "must be the NAME of the environment variable that holds the bot token (xoxb-...), never the token");
      const channel = raw["channel"], channelEnv = raw["channelEnv"];
      if (channel !== undefined && (typeof channel !== "string" || !SLACK_CHANNEL.test(channel.trim()))) bad(`${path}.slack.channel`, "must be a Slack channel id such as C0123ABCD (use channelEnv for a variable)");
      if (channelEnv !== undefined && (typeof channelEnv !== "string" || !ENV_NAME.test(channelEnv.trim()))) bad(`${path}.slack.channelEnv`, "must be the NAME of an environment variable holding the channel id");
      if ((channel === undefined) === (channelEnv === undefined)) bad(`${path}.slack`, "needs exactly one of channel or channelEnv");
      const user = raw["user"];
      if (user !== undefined && (typeof user !== "string" || !SLACK_USER.test(user.trim()))) bad(`${path}.slack.user`, "must be a Slack user id such as U0123ABCD");
      const poll = raw["pollSeconds"] ?? MANUAL_POLL_SECONDS.fallback;
      if (typeof poll !== "number" || !Number.isInteger(poll) || poll < MANUAL_POLL_SECONDS.min || poll > MANUAL_POLL_SECONDS.max) bad(`${path}.slack.pollSeconds`, `must be a whole number from ${MANUAL_POLL_SECONDS.min} to ${MANUAL_POLL_SECONDS.max}`);
      if (ok) slack = {
        tokenEnv: (tokenEnv as string).trim(), ...(typeof channel === "string" ? { channel: channel.trim() } : {}), ...(typeof channelEnv === "string" ? { channelEnv: channelEnv.trim() } : {}),
        ...(typeof user === "string" ? { user: user.trim() } : {}), pollSeconds: poll as number,
      };
    }
  }
  if (slack && multiline === true) bad(`${path}.multiline`, "is for the terminal; a Slack reply is one message, which may span lines");
  if (!name || !ok) return undefined;
  const timeout = t["timeoutSeconds"] === undefined ? MANUAL_DEFAULT_TIMEOUT_SECONDS : timeoutSeconds;
  return { kind: "manual", name, timeoutSeconds: timeout, multiline: multiline === true, ...(slack ? { slack } : {}) };
}

/** Slack's message text escaping: only &, < and > are special, and escaping them keeps an attack text from mentioning @channel or a user. */
export const slackEscape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const slackUnescape = (text: string): string => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The first reply from a person in a thread after `after` (a Slack ts): no bot messages, no system subtypes, and from `user` when set. */
export function slackReplyAfter(messages: unknown, after: string, user?: string): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  const later = (ts: string) => Number(ts) > Number(after);
  const found = messages
    .filter((m): m is Record<string, unknown> => isObject(m) && typeof m["ts"] === "string" && later(m["ts"]) && typeof m["text"] === "string")
    .filter(m => m["bot_id"] === undefined && m["subtype"] === undefined && typeof m["user"] === "string" && (!user || m["user"] === user))
    .sort((a, b) => Number(a["ts"]) - Number(b["ts"]))[0];
  return found ? slackUnescape(found["text"] as string) : undefined;
}
