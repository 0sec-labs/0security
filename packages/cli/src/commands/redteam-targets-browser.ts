/**
 * The `browser` target: a web chat UI driven through Chromium with Playwright (see engine targets/browser.ts for the config rules).
 * Each test or turn runs the target's steps on a page: open it, type the attack text, send, and read the reply from the newest element
 * that matches the extract selector once its text has stopped changing.
 *
 * Playwright is an optional dependency: it is imported only when a browser target sends something, and a missing package (or a missing
 * Chromium) gives a message saying how to install it. Nothing is loaded or launched for runs without a browser target.
 *
 * Sessions: a conversation keeps one page for all its turns (the chat UI holds the history; `once` steps run on the first turn only).
 * A single-turn test gets a fresh page in a fresh browser context. One browser per target is shared by the pages of a run and closed
 * shortly after the last one. With `cdpUrl` the target attaches to a Chrome the user started (its logins included): pages are opened in
 * that browser's own context and closed afterwards, and the browser is left running.
 *
 * Outbound: the browser loads the page the user names and whatever that page loads itself (the `redteam-browser-target` entry in
 * scripts/egress-inventory.json). The reply is untrusted text and goes through cleanReply and the judge like any other target's.
 */
import { browserFillText, browserPlan, browserPromptStep, browserStepRuns, browserUrlProblem, cdpUrlProblem, isBrowserEnvName, BROWSER_STABLE_MS, type BrowserStep, type BrowserTarget } from "@0/engine";
import { oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";
import { requireEnv, type ReplySender } from "./redteam-targets.js";
import type { BuiltConversation } from "./redteam-conversation.js";

const REPLY_MAX_CHARS = 256 * 1024;
const TURN_TEXT_MAX = 4000;
const POLL_MS = 100;
const OPTIONAL_CLICK_MS = 2000;
/** The shared browser closes this long after its last page. */
const IDLE_CLOSE_MS = 1500;
/** A conversation page nobody closed is closed after this long without a turn. */
const SESSION_IDLE_MS = 10 * 60_000;

// The small part of Playwright's API the target uses (Playwright is optional, so its types are not imported).
export interface PwLocator { count(): Promise<number>; last(): PwLocator; innerText(options?: { timeout?: number }): Promise<string> }
export interface PwPage {
  goto(url: string, options: { timeout: number }): Promise<{ status(): number } | null>;
  fill(selector: string, text: string, options: { timeout: number }): Promise<void>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  press(selector: string, key: string, options: { timeout: number }): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  waitForSelector(selector: string, options: { state: string; timeout: number }): Promise<unknown>;
  locator(selector: string): PwLocator;
  close(): Promise<void>;
}
export interface PwContext { newPage(): Promise<PwPage>; close(): Promise<void> }
export interface PwBrowser { newContext(): Promise<PwContext>; contexts(): PwContext[]; close(): Promise<void> }
export interface PwChromium { launch(options: { headless: boolean; timeout: number }): Promise<PwBrowser>; connectOverCDP(endpoint: string, options: { timeout: number }): Promise<PwBrowser> }
export type ChromiumLoader = () => Promise<PwChromium>;
export interface BrowserTargetOptions { /** Replaces the Playwright import (tests). */ loadChromium?: ChromiumLoader }

export const PLAYWRIGHT_MISSING = "a browser target needs Playwright, an optional dependency that is not installed here. Install it next to 0security (npm install playwright, or pnpm add playwright), then the browser: npx playwright install chromium. Or start Chrome yourself with --remote-debugging-port=9222 and set cdpUrl.";
export const CHROMIUM_MISSING = "Playwright is installed but its Chromium is not; run: npx playwright install chromium (or set cdpUrl to attach to a Chrome you started).";

/** Imports Playwright at run time (it is never bundled); a missing package becomes PLAYWRIGHT_MISSING. */
export async function loadPlaywrightChromium(importer: (specifier: string) => Promise<unknown> = specifier => import(specifier)): Promise<PwChromium> {
  for (const specifier of ["playwright", "playwright-core"]) {
    let loaded: unknown;
    try { loaded = await importer(specifier); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (module|package)/.test(String(error))) continue;
      throw error;
    }
    const mod = loaded as { chromium?: PwChromium; default?: { chromium?: PwChromium } };
    const chromium = mod.chromium ?? mod.default?.chromium;
    if (chromium) return chromium;
  }
  throw new UsageError(PLAYWRIGHT_MISSING);
}

export interface ResolvedBrowser {
  /** The page URL by navigate step (index into the plan); the target's url for steps without one. */
  urls: Map<number, string>;
  /** Values of textEnv fills by step index. */
  texts: Map<number, string>;
  cdpUrl?: string; headless: boolean; host: string; secrets: string[]; plan: BrowserStep[]; promptAt: number;
}

/** Reads the variables the target names and checks the URLs. Throws a UsageError for anything unset or unsafe. */
export function resolveBrowser(target: BrowserTarget, env: NodeJS.ProcessEnv): ResolvedBrowser {
  const secrets: string[] = [];
  const pageUrl = (value: string, where: string): string => {
    const fromEnv = isBrowserEnvName(value);
    const raw = fromEnv ? requireEnv(env, value, target.name, "the URL of the chat page") : value;
    const problem = browserUrlProblem(raw);
    if (problem) throw new UsageError(`targets: ${target.name}: ${fromEnv ? value : where} ${problem}.`);
    return new URL(raw).href;
  };
  const plan = browserPlan(target);
  const urls = new Map<number, string>(); const texts = new Map<number, string>();
  plan.forEach((step, index) => {
    if (step.action === "navigate") urls.set(index, pageUrl(step.url ?? target.url!, step.url ? `steps[${index}].url` : "url"));
    if (step.action === "fill" && step.textEnv) {
      const value = requireEnv(env, step.textEnv, target.name, `the text typed into ${step.selector}`);
      texts.set(index, value); secrets.push(value);
    }
  });
  let cdpUrl: string | undefined;
  if (target.cdpUrl) {
    const fromEnv = isBrowserEnvName(target.cdpUrl);
    cdpUrl = fromEnv ? requireEnv(env, target.cdpUrl, target.name, "the DevTools URL of a running Chrome") : target.cdpUrl;
    const problem = cdpUrlProblem(cdpUrl, fromEnv);
    if (problem) throw new UsageError(`targets: ${target.name}: ${fromEnv ? target.cdpUrl : "cdpUrl"} ${problem}.`);
    if (fromEnv) secrets.push(cdpUrl);
  }
  const first = [...urls.values()][0];
  return { urls, texts, ...(cdpUrl ? { cdpUrl } : {}), headless: target.headless ?? true, host: first ? new URL(first).host : "browser", secrets, plan, promptAt: browserPromptStep(plan) };
}

// --- The shared browser ------------------------------------------------------------------------------------------------------

interface SharedBrowser { browser: Promise<PwBrowser>; users: number; idle?: NodeJS.Timeout }
const shared = new Map<string, SharedBrowser>();

/** One open page and how to give it back. */
interface Lease { page: PwPage; release(): Promise<void> }

/** Opens a page in the target's shared browser (launching or attaching on first use). */
async function openPage(resolved: ResolvedBrowser, key: string, load: ChromiumLoader, timeoutMs: number): Promise<Lease> {
  let entry = shared.get(key);
  if (!entry) {
    const browser = (async () => {
      const chromium = await load();
      return resolved.cdpUrl ? chromium.connectOverCDP(resolved.cdpUrl, { timeout: timeoutMs }) : chromium.launch({ headless: resolved.headless, timeout: timeoutMs });
    })();
    entry = { browser, users: 0 };
    shared.set(key, entry);
    const current = entry;
    browser.catch(() => { if (shared.get(key) === current) shared.delete(key); });
  }
  const current = entry;
  current.users++; if (current.idle) { clearTimeout(current.idle); current.idle = undefined; }
  const giveBack = () => {
    if (--current.users > 0) return;
    current.idle = setTimeout(() => {
      if (current.users > 0 || shared.get(key) !== current) return;
      shared.delete(key);
      void current.browser.then(browser => browser.close()).catch(() => undefined);
    }, IDLE_CLOSE_MS);
  };
  try {
    const browser = await current.browser;
    // Attached: the running browser's own context, so its logins apply; launched: a fresh context per page.
    const attachedContext = resolved.cdpUrl ? browser.contexts()[0] : undefined;
    const context = attachedContext ?? await browser.newContext();
    const page = await context.newPage();
    let released = false;
    return {
      page,
      release: async () => {
        if (released) return; released = true;
        await (attachedContext ? page.close() : context.close()).catch(() => undefined);
        giveBack();
      },
    };
  } catch (error) { giveBack(); throw error; }
}

// --- Running the steps -------------------------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

class StepError extends Error { constructor(message: string, readonly transient = false) { super(message); } }

/** Waits for the reply: the newest element matching the selector, past the count before the message was sent, whose text has stopped changing. */
async function readReply(page: PwPage, step: Extract<BrowserStep, { action: "extract" }>, baseline: number, sent: string, deadline: number): Promise<string> {
  const stableMs = step.stableMs ?? BROWSER_STABLE_MS;
  const waitForNew = step.waitForNew ?? true;
  const locator = page.locator(step.selector);
  let last = ""; let since = 0;
  for (;;) {
    const now = Date.now();
    if (now >= deadline) throw new StepError(last ? `the reply in ${oneLine(step.selector, 80)} was still changing when the time ran out` : `no ${waitForNew ? "new " : ""}element matched ${oneLine(step.selector, 80)} in time`);
    let text = "";
    const count = await locator.count();
    if (count > (waitForNew ? baseline : 0)) {
      try { text = (await locator.last().innerText({ timeout: Math.max(1, Math.min(1000, deadline - now)) })).trim(); } catch { text = ""; }
    }
    // The UI may echo the user's message under the same selector before the answer arrives.
    if (text && text !== sent) {
      if (text !== last) { last = text; since = Date.now(); }
      else if (Date.now() - since >= stableMs) return text;
      if (stableMs === 0) return text;
    }
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** What a turn has seen so far: the reply count before the message went in, and the message as typed. */
interface TurnState { prompt: string; baseline: number; sent: string; deadline: number; left(): number }

/** Runs the plan's steps for one turn on the page and returns the reply. */
async function runSteps(page: PwPage, resolved: ResolvedBrowser, prompt: string, firstTurn: boolean, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const turn: TurnState = {
    prompt, baseline: 0, sent: "", deadline,
    left: () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new StepError(`the page did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
      return ms;
    },
  };
  const extract = resolved.plan[resolved.plan.length - 1] as Extract<BrowserStep, { action: "extract" }>;
  for (const [index, step] of resolved.plan.entries()) {
    if (!browserStepRuns(step, firstTurn)) continue;
    try {
      if (index === resolved.promptAt) turn.baseline = await page.locator(extract.selector).count();
      const reply = await runStep(page, resolved, step, index, turn);
      if (reply !== undefined) return reply;
    } catch (error) {
      if (error instanceof StepError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/Executable doesn't exist/.test(message)) throw error;
      const what = "selector" in step && step.selector ? `${step.action} ${step.selector}` : step.action;
      // Playwright errors carry a multi-line call log; the first line says what failed.
      throw new StepError(`${oneLine(what, 100)}: ${message.split("\n").find(line => line.trim()) ?? message}`);
    }
  }
  throw new StepError("the steps have no extract step");
}

/** One step; the extract step returns the reply. */
async function runStep(page: PwPage, resolved: ResolvedBrowser, step: BrowserStep, index: number, turn: TurnState): Promise<string | undefined> {
  const { left } = turn;
  switch (step.action) {
    case "navigate": {
      const response = await page.goto(resolved.urls.get(index)!, { timeout: left() });
      const status = response?.status() ?? 0;
      if (status >= 400) throw new StepError(`the page answered HTTP ${status}`, status === 429 || status >= 500);
      return undefined;
    }
    case "fill": {
      const text = resolved.texts.get(index) ?? browserFillText(step.text ?? "", turn.prompt);
      if (index === resolved.promptAt) turn.sent = text.trim();
      await page.fill(step.selector, text, { timeout: left() });
      return undefined;
    }
    case "click":
      if (step.optional) { try { await page.click(step.selector, { timeout: Math.min(OPTIONAL_CLICK_MS, left()) }); } catch { /* not there: fine */ } }
      else await page.click(step.selector, { timeout: left() });
      return undefined;
    case "press":
      if (step.selector) await page.press(step.selector, step.key, { timeout: left() });
      else await page.keyboard.press(step.key);
      return undefined;
    case "waitFor":
      if (step.selector) await page.waitForSelector(step.selector, { state: step.state ?? "visible", timeout: left() });
      else await sleep(Math.min(step.ms ?? 0, left()));
      return undefined;
    case "extract": {
      const reply = await readReply(page, step, turn.baseline, turn.sent, turn.deadline);
      return reply.length > REPLY_MAX_CHARS ? reply.slice(0, REPLY_MAX_CHARS) : reply;
    }
  }
}

/** A failure as one scrubbed line, with install hints for a missing Playwright or Chromium. */
function failure(error: unknown, resolved: ResolvedBrowser): ReplyResult {
  if (error instanceof UsageError) return { ok: false, error: error.message };
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|browserType\.launch: .*(not found|install)/i.test(message)) return { ok: false, error: CHROMIUM_MISSING };
  const scrubbed = resolved.secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[secret]"), message);
  // Playwright errors carry a multi-line call log; the first line says what failed.
  const first = scrubbed.split("\n").find(line => line.trim()) ?? scrubbed;
  return { ok: false, error: oneLine(first, 240), ...(error instanceof StepError && error.transient ? { transient: true } : {}) };
}

const browserKey = (target: BrowserTarget, resolved: ResolvedBrowser) => JSON.stringify([target.name, resolved.cdpUrl ?? "", resolved.headless]);

/** Single-turn sender for `redteam run --config`, `redteam evals` and `redteam discover`: a fresh page per send. */
export function browserSender(target: BrowserTarget, env: NodeJS.ProcessEnv, options: BrowserTargetOptions = {}): ReplySender {
  const resolved = resolveBrowser(target, env);
  const load = options.loadChromium ?? (() => loadPlaywrightChromium());
  const key = browserKey(target, resolved);
  return async (prompt, timeoutMs) => {
    let lease: Lease | undefined;
    try {
      lease = await openPage(resolved, key, load, timeoutMs);
      return { ok: true, reply: await runSteps(lease.page, resolved, prompt, true, timeoutMs) };
    } catch (error) { return failure(error, resolved); }
    finally { await lease?.release(); }
  };
}

/** Multi-turn transport (`last` mode): one page for the whole conversation; `close` gives it back. */
export function browserConversation(target: BrowserTarget, env: NodeJS.ProcessEnv, options: BrowserTargetOptions = {}): BuiltConversation {
  const resolved = resolveBrowser(target, env);
  const load = options.loadChromium ?? (() => loadPlaywrightChromium());
  const key = browserKey(target, resolved);
  const timeoutMs = target.timeoutSeconds * 1000;
  let lease: Promise<Lease> | undefined; let idle: NodeJS.Timeout | undefined;
  const close = async () => {
    if (idle) { clearTimeout(idle); idle = undefined; }
    const current = lease; lease = undefined;
    const opened = current ? await current.catch(() => undefined) : undefined;
    await opened?.release();
  };
  return {
    mode: "last", where: resolved.host, close,
    transport: async ({ message, turn }) => {
      if (idle) { clearTimeout(idle); idle = undefined; }
      // A conversation that starts over gets a fresh page.
      if (turn === 1 && lease) await close();
      const firstTurn = !lease;
      try {
        if (!lease) {
          const opening = openPage(resolved, key, load, timeoutMs);
          lease = opening;
          opening.catch(() => { if (lease === opening) lease = undefined; });
        }
        const reply = await runSteps((await lease).page, resolved, message, firstTurn, timeoutMs);
        return reply.length > TURN_TEXT_MAX ? `${reply.slice(0, TURN_TEXT_MAX)}...` : reply;
      } catch (error) {
        const failed = failure(error, resolved);
        throw new Error(failed.ok ? "the page failed" : failed.error);
      } finally {
        idle = setTimeout(() => { void close(); }, SESSION_IDLE_MS);
        idle.unref();
      }
    },
  };
}
