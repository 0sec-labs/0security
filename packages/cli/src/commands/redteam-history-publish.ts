/**
 * `0 redteam history publish <run> --console-url <url>`: sends one saved run to the user's own 0security console and prints the
 * link to its run page there. There is no default console and no hosted service: without --console-url nothing is sent and no link
 * is made. The token comes from an environment variable (ZERO_CONSOLE_TOKEN unless --token-env names another); for a console on
 * this computer the running console's own token is used when that variable is unset. ZERO_REDTEAM_SHARING=off turns publishing off.
 */
import { historyDir, HistoryError, listRuns, nodeHistoryFs, readRun, type HistoryFs } from "@0/engine";
import { SHARING_ENV, sharingEnabled } from "../web/redteam-publish.js";
import { UsageError } from "./output.js";

export const DEFAULT_TOKEN_ENV = "ZERO_CONSOLE_TOKEN";
const TIMEOUT_MS = 60_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface PublishOptions { config?: string; consoleUrl?: string; tokenEnv?: string; kind?: string }
export interface PublishDeps {
  out(text: string): void;
  err(text: string): void;
  fs: HistoryFs;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  /** The URL and token of the console running on this computer, if any. */
  localConsole(): Promise<{ url: string; token: string } | null>;
}
const defaults: PublishDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  fs: nodeHistoryFs,
  env: process.env,
  fetch: (input, init) => fetch(input, init),
  localConsole: async () => (await import("../local-engine.js")).discoverLocalEngine(),
};

const isLoopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);

/**
 * The console's base URL (it may sit under a path behind a proxy). Plain http is accepted only for a
 * console on this computer, so the token never crosses a network in clear text.
 */
export function consoleBase(given: string): URL {
  let url: URL;
  try { url = new URL(given); } catch { throw new UsageError("--console-url must be a URL such as https://console.example.com."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--console-url must start with https:// (or http:// for a console on this environment).");
  if (url.protocol === "http:" && !isLoopback(url.hostname)) throw new UsageError("--console-url must use https:// unless the console runs on this environment; the token would travel in clear text.");
  if (url.username || url.password) throw new UsageError("--console-url must not contain a user name or password; put the token in an environment variable.");
  if (url.search || url.hash) throw new UsageError("--console-url must not have a query or fragment.");
  return url;
}

/** `<base>/<path>`, keeping a base path such as https://host/0security. */
export const underBase = (base: URL, path: string): string => `${base.origin}${base.pathname.replace(/\/+$/, "")}${path}`;

async function tokenFor(base: URL, options: PublishOptions, deps: PublishDeps): Promise<string> {
  const name = options.tokenEnv ?? DEFAULT_TOKEN_ENV;
  if (!ENV_NAME.test(name)) throw new UsageError("--token-env must be the name of an environment variable.");
  const token = deps.env[name]?.trim();
  if (token) return token;
  if (isLoopback(base.hostname)) {
    const local = await deps.localConsole().catch(() => null);
    if (local && new URL(local.url).origin === base.origin) return local.token;
  }
  throw new UsageError(`Set ${name} to the console's token (the engine token of a server console, from its --engine-token-env).`);
}

/** `latest` with --kind means the newest run of that kind. */
function resolveRef(dir: string, ref: string, kind: string | undefined, fs: HistoryFs): string {
  if (!(kind && ref === "latest")) return ref;
  const found = listRuns(dir, fs).runs.find(run => run.kind === kind);
  if (!found) throw new HistoryError(`no ${kind} runs stored yet`);
  return found.id;
}

export async function runHistoryPublish(ref: string, options: PublishOptions, deps: PublishDeps = defaults): Promise<number> {
  if (!sharingEnabled(deps.env)) throw new UsageError(`Sharing is turned off (${SHARING_ENV}); nothing was published.`);
  if (!options.consoleUrl) throw new UsageError("publish needs --console-url <url> (your own console; there is no default).");
  if (options.kind !== undefined && options.kind !== "attack" && options.kind !== "eval") throw new UsageError("--kind must be attack or eval.");
  const base = consoleBase(options.consoleUrl);
  const token = await tokenFor(base, options, deps);
  const dir = historyDir(options.config ?? "redteam.yaml");
  let run;
  try { run = readRun(dir, resolveRef(dir, ref, options.kind, deps.fs), deps.fs); } catch (error) { if (error instanceof HistoryError) throw new UsageError(error.message); throw error; }
  let response: Response;
  try {
    response = await deps.fetch(underBase(base, "/api/redteam/runs/publish"), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ run }),
    });
  } catch (error) {
    throw new UsageError(`Could not reach the console at ${base.origin}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
  }
  const body = await response.json().catch(() => null) as { id?: unknown; error?: unknown } | null;
  if (!response.ok) {
    const reason = typeof body?.error === "string" ? body.error.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300) : `HTTP ${response.status}`; // eslint-disable-line no-control-regex
    throw new UsageError(`The console refused the run (${response.status}): ${reason}`);
  }
  if (body?.id !== run.id) throw new UsageError("The console answered without the run id; is --console-url a 0security console?");
  const link = underBase(base, `/redteam/runs/${encodeURIComponent(run.id)}`);
  deps.err(response.status === 201 ? `Published run ${run.id}.` : `The console already holds run ${run.id}.`);
  deps.out(`${link}\n`);
  return 0;
}
