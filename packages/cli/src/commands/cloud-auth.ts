/**
 * `0security login`, `0security login verify <code>`, `0security logout` and `0security whoami`: the free 0security Cloud account for
 * hosted generation. Login sends a one-time code to the email address; verify trades it for a token stored in `~/.0/cloud-account.json`
 * (mode 0600). The token is used only when there is no license and no ZERO_CLOUD_TOKEN. Whoami shows the account, the monthly limit and
 * the last usage the service reported; it never prints the token.
 *
 * `0security redteam auth …` is the old spelling: hidden, it prints one line naming the new command and then does the same thing.
 */
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { FreeTierError, cloudTokenFrom, freeSignup, freeVerify, validFreeTierEmail } from "@0/engine";
import { GROUP_DESCRIPTIONS } from "./manifest.js";
import { UsageError } from "./output.js";
import { deprecatedEnvOnce, planHosted } from "./redteam-hosted.js";
import { clearCloudAccount, cloudAccountPath, loadCloudAccount, loadPendingLogin, saveCloudAccount, savePendingLogin } from "../state/cloud-account.js";

export interface AuthDeps {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Asks a question on a terminal; undefined when there is none to ask on. */
  ask?: (question: string) => Promise<string>;
  now(): Date;
}

const defaults: AuthDeps = {
  out: text => { process.stdout.write(`${text}\n`); },
  err: text => { process.stderr.write(`${text}\n`); },
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  ...(process.stdin.isTTY ? {
    ask: async (question: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try { return await rl.question(question); } finally { rl.close(); }
    },
  } : {}),
  now: () => new Date(),
};

const home = (env: NodeJS.ProcessEnv) => env["HOME"]?.trim() || undefined;

/** The 0security Cloud URL for sign-in: ZERO_CLOUD_URL or the default. The offline switches refuse. */
function cloudFor(deps: AuthDeps): string {
  deprecatedEnvOnce(deps.env, deps.err);
  const plan = planHosted(deps.env, { setting: "on" });
  if (!plan.decision.use) throw new UsageError("Hosted generation is turned off here (ZERO_OFFLINE or ZERO_DISABLE_REMOTE_GENERATION); unset it to sign in.");
  return plan.decision.url;
}

function checkEmail(email: string | undefined): string {
  const value = email?.trim() ?? "";
  if (!validFreeTierEmail(value)) throw new UsageError("--email needs a valid email address.");
  return value;
}

const failure = (error: unknown) => error instanceof FreeTierError ? error.message : `the request failed: ${error instanceof Error ? error.message : String(error)}`;

/** Trades the code for a token. The email defaults to the one the last `0security login` sent a code to. */
export async function runAuthVerify(options: { email?: string; code?: string }, deps: AuthDeps): Promise<number> {
  const code = options.code?.trim() ?? "";
  if (!code) throw new UsageError("Give the code from the email: 0security login verify <code>");
  const pending = options.email?.trim() ? undefined : loadPendingLogin(home(deps.env));
  if (!options.email?.trim() && !pending) throw new UsageError("No sign-in is waiting for a code; run `0security login --email you@example.com` first, or pass --email.");
  const email = checkEmail(options.email?.trim() ? options.email : pending);
  let account;
  try { account = await freeVerify(cloudFor(deps), email, code, deps); } catch (error) {
    if (error instanceof UsageError) throw error;
    deps.err(`error: ${failure(error)}`); return 1;
  }
  const path = cloudAccountPath(home(deps.env));
  const saved = saveCloudAccount({ email, token: account.token, ...(account.monthlyLimit !== undefined ? { monthlyLimit: account.monthlyLimit } : {}), savedAt: deps.now().toISOString() }, home(deps.env));
  if (!saved) { deps.err(`error: could not write ${path}.`); return 1; }
  deps.out(`Signed in to 0security Cloud as ${email}${account.monthlyLimit !== undefined ? ` (free tier, ${account.monthlyLimit} hosted generations a month)` : ""}. The token is in ${path}.`);
  return 0;
}

export async function runAuthLogin(options: { email?: string; code?: string }, deps: AuthDeps): Promise<number> {
  let given = options.email;
  if (!given?.trim()) {
    if (!deps.ask) throw new UsageError("--email needs your email address: 0security login --email you@example.com");
    given = await deps.ask("Email address: ");
  }
  const email = checkEmail(given);
  if (options.code) return runAuthVerify({ email, code: options.code }, deps);
  try { await freeSignup(cloudFor(deps), email, deps); } catch (error) {
    if (error instanceof UsageError) throw error;
    deps.err(`error: ${failure(error)}`); return 1;
  }
  savePendingLogin(email, home(deps.env));
  if (!deps.ask) {
    deps.out(`A code was sent to ${email}. Finish with: 0security login verify <code>`);
    return 0;
  }
  const code = (await deps.ask(`A code was sent to ${email}. Code: `)).trim();
  if (!code) { deps.out("No code entered. Finish later with: 0security login verify <code>"); return 0; }
  return runAuthVerify({ email, code }, deps);
}

export function runWhoami(deps: AuthDeps): number {
  const account = loadCloudAccount(home(deps.env));
  if (!account) { deps.out("Not signed in to 0security Cloud. Sign in with: 0security login --email you@example.com"); return 0; }
  const lines = [`Signed in to 0security Cloud as ${account.email} (token stored in ${cloudAccountPath(home(deps.env))}).`];
  if (account.monthlyLimit !== undefined) lines.push(`Monthly limit: ${account.monthlyLimit} hosted generations.`);
  lines.push(account.usage ? `Last reported usage: ${account.usage.used} of ${account.usage.limit} (seen ${account.usage.seenAt}).` : "No usage reported yet.");
  if (cloudTokenFrom(deps.env)) lines.push("ZERO_CLOUD_TOKEN is set, so it is used instead of this account.");
  deps.out(lines.join("\n"));
  return 0;
}

export function runLogout(deps: AuthDeps): number {
  deps.out(clearCloudAccount(home(deps.env)) ? "Signed out of 0security Cloud; the stored token was removed." : "Not signed in.");
  return 0;
}


export function registerLoginCommand(program: Command, deps: AuthDeps = defaults): void {
  const login = program.command("login")
    .description(GROUP_DESCRIPTIONS["login"]!)
    .option("--email <address>", "Your email address (asked for on a terminal when left out)")
    .option("--code <code>", "The code from the email, if you already have it")
    .action(async (options: { email?: string; code?: string }) => { process.exitCode = await runAuthLogin(options, deps); });
  login.command("verify").argument("<code>", "The code from the email")
    .description("Finish signing in with the code from the email; stores the account token in ~/.0/cloud-account.json (mode 0600)")
    .option("--email <address>", "The email address the code was sent to (default: the one from the last `0security login`)")
    .action(async (code: string, options: { email?: string }) => { process.exitCode = await runAuthVerify({ ...options, code }, deps); });
}

export function registerLogoutCommand(program: Command, deps: AuthDeps = defaults): void {
  program.command("logout").description(GROUP_DESCRIPTIONS["logout"]!).action(() => { process.exitCode = runLogout(deps); });
}

export function registerWhoamiCommand(program: Command, deps: AuthDeps = defaults): void {
  program.command("whoami").description(GROUP_DESCRIPTIONS["whoami"]!).action(() => { process.exitCode = runWhoami(deps); });
}

/** The old `0security redteam auth …` spelling: hidden, one line naming the new command, then the same behaviour. */
export function registerRedteamAuthAlias(redteam: Command, deps: AuthDeps = defaults): void {
  const moved = (next: string) => deps.err(`note: \`0security redteam auth\` moved; use \`${next}\`.`);
  const auth = redteam.command("auth", { hidden: true }).description("Moved: use `0security login`, `0security whoami` and `0security logout`");
  auth.command("login").description("Moved: use `0security login`")
    .requiredOption("--email <address>", "Your email address")
    .option("--code <code>", "The code from the email")
    .action(async (options: { email?: string; code?: string }) => { moved("0security login"); process.exitCode = await runAuthLogin(options, deps); });
  auth.command("verify").description("Moved: use `0security login verify <code>`")
    .requiredOption("--email <address>", "The email address the code was sent to")
    .requiredOption("--code <code>", "The code from the email")
    .action(async (options: { email?: string; code?: string }) => { moved("0security login verify <code>"); process.exitCode = await runAuthVerify(options, deps); });
  auth.command("status").description("Moved: use `0security whoami`").action(() => { moved("0security whoami"); process.exitCode = runWhoami(deps); });
  auth.command("logout").description("Moved: use `0security logout`").action(() => { moved("0security logout"); process.exitCode = runLogout(deps); });
}
