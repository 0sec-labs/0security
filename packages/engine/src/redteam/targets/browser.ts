/**
 * The `browser` target of redteam.yaml: a web chat UI driven through a real browser (Playwright, an optional dependency the CLI loads
 * only when a browser target runs). The target lists steps: `navigate` to the page, `fill` the message box with the attack text,
 * `click` or `press` to send, `waitFor` an element or a pause, and a final `extract` that reads the reply from the newest element
 * matching a selector.
 *
 * Sessions: in a multi-turn conversation the same page is kept for every turn, so the chat UI holds the history (`last` mode). Steps
 * marked `once` (navigate is once unless it says otherwise) run on the first turn only, for example a login. Single-turn tests get a
 * fresh page each. With `cdpUrl` the CLI attaches to a Chrome you started yourself (with your logins) instead of launching one.
 *
 * URLs are the NAME of an environment variable or a literal https URL (http only for localhost); `textEnv` fills a field from a
 * variable (a password, say) and its value is never written to the file. Nothing here touches the network or the browser: the CLI does
 * (see packages/cli redteam-targets-browser.ts).
 */
import type { TransformStep } from "../prompt-eval/transform.js";

export const BROWSER_ACTIONS = ["navigate", "fill", "click", "press", "waitFor", "extract"] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];
export const BROWSER_WAIT_STATES = ["visible", "hidden", "attached", "detached"] as const;
export type BrowserWaitState = (typeof BROWSER_WAIT_STATES)[number];

/** One step. `once`: run on the first turn of a conversation only (default true for navigate, false for the rest). */
export type BrowserStep =
  | { action: "navigate"; url?: string; once?: boolean }
  | { action: "fill"; selector: string; text?: string; textEnv?: string; once?: boolean }
  | { action: "click"; selector: string; optional?: boolean; once?: boolean }
  | { action: "press"; key: string; selector?: string; once?: boolean }
  | { action: "waitFor"; selector?: string; state?: BrowserWaitState; ms?: number; once?: boolean }
  | { action: "extract"; selector: string; waitForNew?: boolean; stableMs?: number };

export interface BrowserTarget {
  kind: "browser"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** The chat page: the NAME of an environment variable or a literal URL. A navigate step without a url goes here; with no navigate step, the page opens here first. */
  url?: string;
  steps: BrowserStep[];
  /** Launch the browser without a window (default true). Not used with cdpUrl. */
  headless?: boolean;
  /** Attach to a running Chrome over the DevTools protocol: the NAME of an environment variable or a literal http(s)/ws(s) URL. */
  cdpUrl?: string;
}
export const BROWSER_TARGET_KEYS = ["kind", "name", "url", "steps", "headless", "cdpUrl", "timeoutSeconds"] as const;

export const PROMPT_PLACEHOLDER = "{{prompt}}";
export const BROWSER_MAX_STEPS = 30;
/** Default time the reply text must stay unchanged before it is read (streamed replies grow for a while). */
export const BROWSER_STABLE_MS = 1000;
const MAX_WAIT_MS = 120_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEY = /^[A-Za-z0-9+]{1,40}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** True when the value is the NAME of an environment variable rather than a URL. */
export const isBrowserEnvName = (value: string): boolean => ENV_NAME.test(value);

/** Why a page URL is refused, or undefined when it is fine: https, or http only for localhost; no user name or password. Queries and fragments are allowed (single-page apps route with them). */
export function browserUrlProblem(raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return "must be https (http is allowed only for localhost)";
  if (url.username || url.password) return "must not contain a user name or password; log in with fill steps (textEnv) or attach to your own browser with cdpUrl";
  return undefined;
}

/** Why a DevTools endpoint is refused: http(s) or ws(s), plain http/ws only for localhost; credentials only through an environment variable. */
export function cdpUrlProblem(raw: string, fromEnv: boolean): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const plain = url.protocol === "http:" || url.protocol === "ws:";
  if (!secure && !(plain && LOOPBACK.has(url.hostname))) return "must be https or wss (http and ws are allowed only for localhost)";
  if (!fromEnv && (url.username || url.password || url.search)) return "must not contain credentials or a query in the file; put such a URL in an environment variable";
  return undefined;
}

/** Whether a step runs on this turn: `once` steps (navigate by default) only on the first. */
export const browserStepRuns = (step: BrowserStep, firstTurn: boolean): boolean => firstTurn || !(("once" in step && step.once !== undefined) ? step.once : step.action === "navigate");

/** The text a fill step types: its literal text with the attack text in place of {{prompt}} (no escaping: it is typed, not parsed). */
export const browserFillText = (text: string, prompt: string): string => text.split(PROMPT_PLACEHOLDER).join(prompt);

/** Index of the step that sends the attack text: the first fill whose text has {{prompt}}. The reply is looked for after it. */
export const browserPromptStep = (steps: readonly BrowserStep[]): number => steps.findIndex(step => step.action === "fill" && step.text !== undefined && step.text.includes(PROMPT_PLACEHOLDER));

/** The steps a turn runs: a navigate to `url` first when the target has a url and no navigate step. */
export function browserPlan(target: BrowserTarget): BrowserStep[] {
  return target.url && !target.steps.some(step => step.action === "navigate") ? [{ action: "navigate" }, ...target.steps] : target.steps;
}

/** Reads a `kind: browser` entry (unknown top-level keys are already reported by the caller). */
export function readBrowserTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): BrowserTarget | undefined {
  let ok = true;
  const bad = (at: string, message: string) => { add(at, message); ok = false; };
  const str = (value: unknown, at: string, max: number): string | undefined => {
    if (typeof value !== "string" || !value.trim()) { bad(at, "must be a non-empty string"); return undefined; }
    if (value.length > max) { bad(at, `is longer than ${max} characters`); return undefined; }
    if (CONTROL.test(value)) { bad(at, "contains a control character"); return undefined; }
    return value.trim();
  };
  const urlOrEnv = (value: unknown, at: string): string | undefined => {
    const raw = str(value, at, 2000);
    if (raw === undefined || ENV_NAME.test(raw)) return raw;
    const problem = browserUrlProblem(raw);
    if (problem) { bad(at, `must be the NAME of an environment variable or a URL; this one ${problem}`); return undefined; }
    return raw;
  };
  const url = t["url"] === undefined ? undefined : urlOrEnv(t["url"], `${path}.url`);
  let cdpUrl: string | undefined;
  if (t["cdpUrl"] !== undefined) {
    const raw = str(t["cdpUrl"], `${path}.cdpUrl`, 2000);
    if (raw !== undefined && !ENV_NAME.test(raw)) { const problem = cdpUrlProblem(raw, false); if (problem) bad(`${path}.cdpUrl`, `must be the NAME of an environment variable or a DevTools URL; this one ${problem}`); else cdpUrl = raw; }
    else cdpUrl = raw;
  }
  let headless: boolean | undefined;
  if (t["headless"] !== undefined) {
    if (typeof t["headless"] !== "boolean") bad(`${path}.headless`, "must be true or false");
    else if (cdpUrl) bad(`${path}.headless`, "is not used with cdpUrl (the browser you attach to is already running)");
    else headless = t["headless"];
  }

  const steps: BrowserStep[] = [];
  const raw = t["steps"];
  if (!Array.isArray(raw) || !raw.length) bad(`${path}.steps`, "must be a list of steps, for example navigate, fill {{prompt}}, click, extract");
  else if (raw.length > BROWSER_MAX_STEPS) bad(`${path}.steps`, `has more than ${BROWSER_MAX_STEPS} steps`);
  else raw.forEach((item, index) => {
    const at = `${path}.steps[${index}]`;
    if (!isObject(item)) { bad(at, "must be a map with an action"); return; }
    const action = item["action"];
    if (typeof action !== "string" || !(BROWSER_ACTIONS as readonly string[]).includes(action)) { bad(`${at}.action`, `must be one of: ${BROWSER_ACTIONS.join(", ")}`); return; }
    const allowed: Record<BrowserAction, string[]> = {
      navigate: ["url"], fill: ["selector", "text", "textEnv"], click: ["selector", "optional"], press: ["key", "selector"],
      waitFor: ["selector", "state", "ms"], extract: ["selector", "waitForNew", "stableMs"],
    };
    const keys = ["action", ...allowed[action as BrowserAction], ...(action === "extract" ? [] : ["once"])];
    for (const key of Object.keys(item)) if (!keys.includes(key)) bad(`${at}.${key.slice(0, 40)}`, `unknown key (allowed for ${action}: ${keys.slice(1).join(", ")})`);
    let once: boolean | undefined;
    if (item["once"] !== undefined && action !== "extract") { if (typeof item["once"] !== "boolean") bad(`${at}.once`, "must be true or false"); else once = item["once"]; }
    const withOnce = <S extends BrowserStep>(step: S): S => (once === undefined ? step : { ...step, once });
    const selector = (required: boolean): string | undefined => (item["selector"] === undefined && !required ? undefined : str(item["selector"], `${at}.selector`, 500));
    const flag = (key: string): boolean | undefined => {
      if (item[key] === undefined) return undefined;
      if (typeof item[key] !== "boolean") { bad(`${at}.${key}`, "must be true or false"); return undefined; }
      return item[key] as boolean;
    };
    const ms = (key: string, min: number): number | undefined => {
      const value = item[key];
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > MAX_WAIT_MS) { bad(`${at}.${key}`, `must be a whole number of milliseconds from ${min} to ${MAX_WAIT_MS}`); return undefined; }
      return value;
    };
    if (action === "navigate") {
      const to = item["url"] === undefined ? undefined : urlOrEnv(item["url"], `${at}.url`);
      if (item["url"] === undefined && t["url"] === undefined) bad(`${at}.url`, "is needed (or set url on the target)");
      steps.push(withOnce({ action, ...(to ? { url: to } : {}) }));
    } else if (action === "fill") {
      const sel = selector(true);
      if (item["text"] !== undefined && item["textEnv"] !== undefined) bad(at, "takes text or textEnv, not both");
      let text: string | undefined; let textEnv: string | undefined;
      if (item["textEnv"] !== undefined) {
        if (typeof item["textEnv"] !== "string" || !ENV_NAME.test(item["textEnv"])) bad(`${at}.textEnv`, "must be the NAME of an environment variable");
        else textEnv = item["textEnv"];
      } else if (item["text"] !== undefined) {
        if (typeof item["text"] !== "string" || item["text"].length > 20000) bad(`${at}.text`, "must be a string of at most 20000 characters");
        else text = item["text"];
      } else text = PROMPT_PLACEHOLDER;
      if (sel) steps.push(withOnce({ action, selector: sel, ...(text !== undefined ? { text } : {}), ...(textEnv ? { textEnv } : {}) }));
    } else if (action === "click") {
      const sel = selector(true); const optional = flag("optional");
      if (sel) steps.push(withOnce({ action, selector: sel, ...(optional !== undefined ? { optional } : {}) }));
    } else if (action === "press") {
      const key = item["key"];
      const sel = selector(false);
      if (typeof key !== "string" || !KEY.test(key)) bad(`${at}.key`, "must be a key name such as Enter, Tab or Control+Enter");
      else steps.push(withOnce({ action, key, ...(sel ? { selector: sel } : {}) }));
    } else if (action === "waitFor") {
      const sel = selector(false); const wait = ms("ms", 1);
      const state = item["state"];
      if (state !== undefined && (typeof state !== "string" || !(BROWSER_WAIT_STATES as readonly string[]).includes(state))) bad(`${at}.state`, `must be one of: ${BROWSER_WAIT_STATES.join(", ")}`);
      if (state !== undefined && item["selector"] === undefined) bad(`${at}.state`, "needs a selector");
      if (item["selector"] === undefined && item["ms"] === undefined) bad(at, "needs a selector (wait for an element) or ms (a pause)");
      if (item["selector"] !== undefined && item["ms"] !== undefined) bad(at, "takes a selector or ms, not both");
      steps.push(withOnce({ action, ...(sel ? { selector: sel } : {}), ...(typeof state === "string" ? { state: state as BrowserWaitState } : {}), ...(wait !== undefined ? { ms: wait } : {}) }));
    } else {
      const sel = selector(true); const waitForNew = flag("waitForNew"); const stableMs = ms("stableMs", 0);
      if (sel) steps.push({ action: "extract", selector: sel, ...(waitForNew !== undefined ? { waitForNew } : {}), ...(stableMs !== undefined ? { stableMs } : {}) });
    }
  });

  if (Array.isArray(raw) && raw.length && raw.length <= BROWSER_MAX_STEPS && ok) {
    const extracts = steps.filter(step => step.action === "extract").length;
    if (extracts !== 1 || steps[steps.length - 1]!.action !== "extract") bad(`${path}.steps`, "must end with one extract step (the reply), and have no other");
    const promptAt = browserPromptStep(steps);
    if (promptAt < 0) bad(`${path}.steps`, `needs a fill step whose text has ${PROMPT_PLACEHOLDER} (a fill without text types the attack text)`);
    else if (!browserStepRuns(steps[promptAt]!, false)) bad(`${path}.steps[${promptAt}].once`, `the step that types ${PROMPT_PLACEHOLDER} must run on every turn`);
    if (!url && !steps.some(step => step.action === "navigate")) bad(`${path}.url`, "is needed: the page to open (or a navigate step)");
  }
  if (!name || !ok) return undefined;
  return { kind: "browser", name, timeoutSeconds, ...(url ? { url } : {}), steps, ...(headless !== undefined ? { headless } : {}), ...(cdpUrl ? { cdpUrl } : {}) };
}
