/**
 * Lifecycle hooks: the operator's own Python or Node functions called at three points of a run (`beforeAll`, `afterEach`, `afterAll`)
 * through the script worker. A hook gets a JSON copy of the run's state, so it can log, notify or export, but it can never change what
 * the run sends, how it is judged or what it writes. Its return value is ignored.
 *
 * Hooks come from the config's `hooks:` block and from `-x file:function` on the command line. A failing hook is reported as a warning
 * and the run goes on; the caller decides whether that is fatal (`--strict`). Hooks run the operator's code with no sandbox, so the caller
 * must gate them behind the same opt-in as script assertions (--unsafe-no-isolation).
 */
import type { ScriptHost } from "./host.js";
import { readScriptSpec, type ScriptSpec } from "./spec.js";

export const HOOK_NAMES = ["beforeAll", "afterEach", "afterAll"] as const;
export type HookName = (typeof HOOK_NAMES)[number];
/** Each hook name maps to the scripts called for it, in order. */
export type HooksConfig = Partial<Record<HookName, ScriptSpec[]>>;
export const HOOK_LIMITS = { perHook: 5, extensions: 10, reportedFailures: 5, contextBytes: 1_500_000 } as const;
export const HOOK_SPEC_KEYS = ["file", "function", "python", "env", "timeoutSeconds"] as const;

const isHookName = (value: string): value is HookName => (HOOK_NAMES as readonly string[]).includes(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const oneLine = (text: string, max = 300): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Reads the config's `hooks:` block. Each hook takes a script mapping (file, function, python, env, timeoutSeconds), a bare file path,
 * or a list of those. The function defaults to the hook's own name. A hook always runs on one worker, so module state in a hook file
 * lasts for the whole run.
 */
export function readHooks(raw: unknown, add: (path: string, message: string) => void): HooksConfig | undefined {
  if (!isObject(raw)) { add("hooks", "must be a mapping of beforeAll, afterEach and afterAll"); return undefined; }
  const out: HooksConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    const path = `hooks.${key.slice(0, 40)}`;
    if (!isHookName(key)) { add(path, `unknown hook (allowed here: ${HOOK_NAMES.join(", ")})`); continue; }
    const items = Array.isArray(value) ? value : [value];
    if (!items.length || items.length > HOOK_LIMITS.perHook) { add(path, `must name 1 to ${HOOK_LIMITS.perHook} scripts`); continue; }
    const specs: ScriptSpec[] = [];
    items.forEach((item, index) => {
      const at = Array.isArray(value) ? `${path}[${index}]` : path;
      const mapping = typeof item === "string" ? { file: item } : item;
      if (!isObject(mapping)) { add(at, "must be a file path or a mapping with file and function"); return; }
      for (const extra of Object.keys(mapping)) if (!(HOOK_SPEC_KEYS as readonly string[]).includes(extra)) add(`${at}.${extra.slice(0, 40)}`, `unknown key (allowed here: ${HOOK_SPEC_KEYS.join(", ")})`);
      const read = readScriptSpec({ ...mapping, file: typeof mapping["file"] === "string" ? stripDotSlash(mapping["file"]) : mapping["file"] }, key);
      for (const [field, message] of read.problems) add(`${at}.${field}`, message);
      if (read.spec) specs.push({ ...read.spec, workers: 1 });
    });
    if (specs.length) out[key] = specs;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `./hooks.mjs` and `hooks.mjs` are the same file; the confinement check works on the plain relative form. */
const stripDotSlash = (file: string): string => file.replace(/^(?:\.\/)+/, "");

/**
 * Parses one `-x file:function` value. A known hook name as the function runs for that hook only; any other function name runs for
 * every hook and can tell them apart by the second argument, `{ hookName }`.
 */
export function parseHookExtension(value: string): { hooks: HookName[]; spec: ScriptSpec } {
  const at = value.lastIndexOf(":");
  if (at <= 0 || at === value.length - 1) throw new HookConfigError(`-x ${oneLine(value, 80)}: write it as file:function, for example hooks.mjs:afterAll`);
  const file = stripDotSlash(value.slice(0, at)); const fn = value.slice(at + 1);
  const read = readScriptSpec({ file, function: fn }, fn);
  if (!read.spec) throw new HookConfigError(`-x ${oneLine(value, 80)}: ${read.problems.map(([field, message]) => `${field} ${message}`).join("; ")}`);
  return { hooks: isHookName(fn) ? [fn] : [...HOOK_NAMES], spec: { ...read.spec, workers: 1 } };
}

/** The config's hooks followed by the `-x` extensions, each hook keeping its order. */
export function mergeHooks(config: HooksConfig | undefined, extensions: readonly string[] = []): HooksConfig {
  if (extensions.length > HOOK_LIMITS.extensions) throw new HookConfigError(`-x may be given at most ${HOOK_LIMITS.extensions} times`);
  const out: HooksConfig = {};
  for (const name of HOOK_NAMES) if (config?.[name]?.length) out[name] = [...config[name]!];
  for (const value of extensions) {
    const { hooks, spec } = parseHookExtension(value);
    for (const name of hooks) out[name] = [...(out[name] ?? []), spec];
  }
  return out;
}

/** Every file the hooks name, relative to the config folder (for watch mode and validation). */
export function hookFiles(hooks: HooksConfig): string[] {
  return [...new Set(HOOK_NAMES.flatMap(name => (hooks[name] ?? []).map(spec => spec.file)))];
}

export const hasHooks = (hooks: HooksConfig): boolean => HOOK_NAMES.some(name => (hooks[name]?.length ?? 0) > 0);

export class HookConfigError extends Error {}

export interface HookFailure { hook: HookName; file: string; function: string; error: string }

/**
 * Calls the hooks of one run through a ScriptHost. `afterEach` calls are queued so the run never waits for them; `drain()` waits for the
 * queue, and the caller drains before `afterAll`. Every failure is kept in `failures` and the first few are reported through `warn`.
 */
export class HookRunner {
  readonly failures: HookFailure[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private reported = 0;

  constructor(private readonly host: Pick<ScriptHost, "hook">, private readonly hooks: HooksConfig, private readonly warn: (message: string) => void = () => undefined) {}

  has(name: HookName): boolean { return (this.hooks[name]?.length ?? 0) > 0; }

  /** Runs every script of one hook in order. Returns true when all of them succeeded (or there were none). */
  async run(name: HookName, context: Record<string, unknown>): Promise<boolean> {
    const specs = this.hooks[name] ?? [];
    if (!specs.length) return true;
    const payload = readOnlyCopy(context);
    let ok = true;
    for (const spec of specs) {
      const outcome = await this.host.hook(spec, name, payload);
      if (outcome.ok) continue;
      ok = false;
      this.fail({ hook: name, file: spec.file, function: spec.function, error: oneLine(outcome.error) });
    }
    return ok;
  }

  /** Queues an `afterEach` call; it runs after the ones before it. */
  afterEach(context: Record<string, unknown>): void {
    if (!this.has("afterEach")) return;
    const snapshot = readOnlyCopy(context);
    this.queue = this.queue.then(() => this.run("afterEach", snapshot)).catch(() => undefined);
  }

  /** Waits for every queued `afterEach`. */
  async drain(): Promise<void> { await this.queue; }

  /** One line per hook that failed, with how many times, for the results file. */
  summary(): string[] {
    const counts = new Map<string, number>();
    for (const failure of this.failures) { const key = `${failure.hook} (${failure.file}:${failure.function})`; counts.set(key, (counts.get(key) ?? 0) + 1); }
    return [...counts].map(([key, count]) => `hook ${key} failed${count > 1 ? ` ${count} times` : ""}; the run was not changed`);
  }

  private fail(failure: HookFailure): void {
    this.failures.push(failure);
    if (this.reported < HOOK_LIMITS.reportedFailures) this.warn(`warning: hook ${failure.hook} (${failure.file}:${failure.function}) failed: ${failure.error}`);
    else if (this.reported === HOOK_LIMITS.reportedFailures) this.warn("warning: more hooks failed; the results file lists them all");
    this.reported++;
  }
}

/** A plain JSON copy: what the hook sees can never reach back into the run. Oversized results are dropped rather than sent. */
function readOnlyCopy(context: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(context)) as Record<string, unknown>;
  if (copy["results"] !== undefined && Buffer.byteLength(JSON.stringify(copy)) > HOOK_LIMITS.contextBytes) {
    delete copy["results"];
    copy["resultsOmitted"] = `the results are larger than ${HOOK_LIMITS.contextBytes} bytes; read them from resultsPath`;
  }
  return copy;
}
