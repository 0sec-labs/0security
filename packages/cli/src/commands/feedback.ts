/**
 * `0 feedback [message]`: build a prefilled GitHub issue link and print it (or open it with --open).
 *
 * The command sends nothing itself. The link carries the message and the version, platform and Node release; you read and
 * submit the issue in your own browser. Logs are never attached automatically: run `0 logs export` and attach the file yourself.
 */
import type { Command } from "commander";
import { VERSION } from "@0/engine/shared";
import { defaultOpenBrowser } from "../open-browser.js";

export const FEEDBACK_ISSUE_URL = "https://github.com/0sec-labs/0security/issues/new";
/** Keep the link well under the length browsers and GitHub accept. */
export const MAX_MESSAGE_CHARS = 4000;

export interface FeedbackOptions { title?: string; open?: boolean }
export interface FeedbackDeps {
  out?: (line: string) => void;
  openBrowser?: (url: string) => Promise<void>;
  version?: string;
  platform?: string;
  node?: string;
}

/** The prefilled new-issue URL for `message`. */
export function feedbackUrl(message: string | undefined, options: { title?: string; version?: string; platform?: string; node?: string } = {}): string {
  const text = (message ?? "").trim().slice(0, MAX_MESSAGE_CHARS);
  const firstLine = text.split("\n", 1)[0] ?? "";
  const title = (options.title?.trim() || (firstLine ? firstLine.slice(0, 80) : "Feedback")).slice(0, 120);
  const body = [
    text || "<!-- What happened, and what did you expect? -->",
    "",
    "<!-- Attach the file from `0 logs export` if it helps. Check it first: it is redacted, but it is your data. -->",
    "",
    "### Environment",
    `- 0security ${options.version ?? VERSION}`,
    `- ${options.platform ?? `${process.platform}-${process.arch}`}`,
    `- Node ${options.node ?? process.version}`,
  ].join("\n");
  const url = new URL(FEEDBACK_ISSUE_URL);
  url.searchParams.set("title", title);
  url.searchParams.set("body", body);
  return url.toString();
}

export async function runFeedback(message: string | undefined, options: FeedbackOptions, deps: FeedbackDeps = {}): Promise<string> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const url = feedbackUrl(message, { title: options.title, version: deps.version, platform: deps.platform, node: deps.node });
  if (options.open) {
    try {
      await (deps.openBrowser ?? defaultOpenBrowser)(url);
      out("Opened a prefilled issue in your browser. Nothing was sent; review it and submit it there.");
    } catch {
      out("Could not open a browser. Open this link to file the issue:");
    }
  } else {
    out("Open this link to file a prefilled issue (nothing has been sent):");
  }
  out(url);
  return url;
}

export function registerFeedbackCommand(program: Command, deps: FeedbackDeps = {}): void {
  program
    .command("feedback")
    .description("Print a prefilled GitHub issue link for a bug or idea (nothing is sent; --open opens it)")
    .argument("[message...]", "What happened or what you would like")
    .option("--title <text>", "Issue title (default: the first line of the message)")
    .option("--open", "Open the link in your browser")
    .action(async (words: string[], opts: FeedbackOptions) => { await runFeedback(words.length ? words.join(" ") : undefined, opts, deps); });
}
