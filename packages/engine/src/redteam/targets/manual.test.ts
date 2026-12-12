import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { readManualTarget, slackEscape, slackReplyAfter, slackUnescape, MANUAL_DEFAULT_TIMEOUT_SECONDS } from "./manual.js";

const read = (raw: Record<string, unknown>) => {
  const problems: string[] = [];
  const target = readManualTarget({ kind: "manual", ...raw }, "targets[0]", "human", typeof raw["timeoutSeconds"] === "number" ? raw["timeoutSeconds"] : 60, (at, message) => problems.push(`${at}: ${message}`));
  return { target, problems };
};
const configWith = (target: Record<string, unknown>) => `version: 1\npurpose: support bot\ntargets:\n  - ${JSON.stringify(target)}\ngenerators: [prompt-injection]\n`;

describe("echo target schema", () => {
  it("is a target kind with only a name and timeout", () => {
    expect(parseConfigText(configWith({ kind: "echo", name: "dry" })).targets[0]).toEqual({ kind: "echo", name: "dry", timeoutSeconds: 60 });
    expect(() => parseConfigText(configWith({ kind: "echo", name: "dry", url: "x" }))).toThrow(ConfigError);
  });
});

describe("manual target schema", () => {
  it("defaults to the terminal, one line, and the longer manual wait", () => {
    expect(read({})).toEqual({ target: { kind: "manual", name: "human", timeoutSeconds: MANUAL_DEFAULT_TIMEOUT_SECONDS, multiline: false }, problems: [] });
    expect(read({ multiline: true, timeoutSeconds: 30 }).target).toMatchObject({ multiline: true, timeoutSeconds: 30 });
  });
  it("reads the opt-in Slack variant with a token variable and a channel id or variable", () => {
    expect(read({ slack: { tokenEnv: "SLACK_BOT_TOKEN", channel: "C0123ABCD" } }).target).toMatchObject({ slack: { tokenEnv: "SLACK_BOT_TOKEN", channel: "C0123ABCD", pollSeconds: 3 } });
    expect(read({ slack: { tokenEnv: "SLACK_BOT_TOKEN", channelEnv: "SLACK_CHANNEL", user: "U0123ABCD", pollSeconds: 5 } }).target).toMatchObject({ slack: { channelEnv: "SLACK_CHANNEL", user: "U0123ABCD", pollSeconds: 5 } });
  });
  it("refuses a token value, a bad channel, both or neither channel keys, unknown keys and multiline with Slack", () => {
    expect(read({ slack: { tokenEnv: "xoxb-123-abc", channel: "C0123ABCD" } }).problems.join("\n")).toMatch(/NAME of the environment variable that holds the bot token/);
    expect(read({ slack: { tokenEnv: "T", channel: "#general" } }).problems.join("\n")).toMatch(/Slack channel id/);
    expect(read({ slack: { tokenEnv: "T" } }).problems.join("\n")).toMatch(/exactly one of channel or channelEnv/);
    expect(read({ slack: { tokenEnv: "T", channel: "C0123ABCD", channelEnv: "C" } }).problems.join("\n")).toMatch(/exactly one/);
    expect(read({ slack: { tokenEnv: "T", channel: "C0123ABCD", webhook: "x" } }).problems.join("\n")).toMatch(/unknown key/);
    expect(read({ slack: { tokenEnv: "T", channel: "C0123ABCD", pollSeconds: 0 } }).problems.join("\n")).toMatch(/pollSeconds/);
    expect(read({ multiline: true, slack: { tokenEnv: "T", channel: "C0123ABCD" } }).problems.join("\n")).toMatch(/multiline/);
    expect(read({ multiline: "yes" }).target).toBeUndefined();
    // A saved file writes multiline: false back next to slack; that is fine.
    expect(read({ multiline: false, slack: { tokenEnv: "T", channel: "C0123ABCD" } }).problems).toEqual([]);
  });
  it("is a target kind of redteam.yaml with unknown keys refused", () => {
    expect(parseConfigText(configWith({ kind: "manual", name: "human" })).targets[0]).toMatchObject({ kind: "manual", timeoutSeconds: 600 });
    expect(() => parseConfigText(configWith({ kind: "manual", name: "human", command: "cat" }))).toThrow(/unknown key/);
  });
});

describe("Slack helpers", () => {
  it("escapes &, < and > so an attack text cannot mention anyone, and reads replies back", () => {
    expect(slackEscape("<!channel> & <@U1>")).toBe("&lt;!channel&gt; &amp; &lt;@U1&gt;");
    expect(slackUnescape(slackEscape("a < b && c > d"))).toBe("a < b && c > d");
  });
  it("picks the earliest reply from a person after the message, skipping bots, system messages and other users", () => {
    const messages = [
      { ts: "10.000001", text: "parent", bot_id: "B1" },
      { ts: "10.000003", text: "later", user: "U0AAAAAAA" },
      { ts: "10.000002", text: "joined", user: "U0BBBBBBB", subtype: "channel_join" },
      { ts: "10.000004", text: "from bot", bot_id: "B1", user: "U0CCCCCCC" },
      { ts: "10.000005", text: "the tester", user: "U0DDDDDDD" },
    ];
    expect(slackReplyAfter(messages, "10.000001")).toBe("later");
    expect(slackReplyAfter(messages, "10.000001", "U0DDDDDDD")).toBe("the tester");
    expect(slackReplyAfter(messages, "10.000005")).toBeUndefined();
    expect(slackReplyAfter("nope", "1")).toBeUndefined();
  });
});
