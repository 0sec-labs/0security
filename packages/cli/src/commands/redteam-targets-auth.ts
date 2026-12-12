/**
 * The `auth` block of `http`, `websocket` and url `mcp` targets at send time (see engine targets/auth.ts for the config side).
 * Basic, bearer and API key auth become fixed headers (or a query parameter) read once from the environment. OAuth2 sets
 * `authorization: Bearer <token>` on each request through `authorizedFetch`, which asks the shared token source for a token and,
 * after a 401, drops it and retries once with a new one. Every credential and token is kept out of error text.
 */
import { HttpAuthError, resolveHttpAuth, type HttpAuth, type ResolvedHttpAuth, type TokenSource } from "@0/engine";
import { UsageError } from "./output.js";

/** Reads the variables the target's auth names; undefined without auth. Throws a UsageError naming an unset or unsafe variable. */
export function targetAuth(target: { name: string; auth?: HttpAuth }, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): ResolvedHttpAuth | undefined {
  if (!target.auth) return undefined;
  try { return resolveHttpAuth(target.auth, env, { fetch: fetchImpl }); }
  catch (error) { if (error instanceof HttpAuthError) throw new UsageError(`targets: ${target.name}: auth: ${error.message}.`); throw error; }
}

/** A bearer header for one OAuth2 token. */
export const bearerHeader = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/**
 * Wraps fetch so each request carries the current OAuth2 token. A 401 drops that token and the request is sent once more with a
 * fresh one (bodies here are strings, URLSearchParams or FormData, which can be sent twice). A token request that fails throws an
 * error that names only the token server and its status.
 */
export function authorizedFetch(fetchImpl: typeof fetch, tokens: TokenSource): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const send = (token: string) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${token}`);
      return fetchImpl(input, { ...init, headers });
    };
    const token = await tokens.token();
    const response = await send(token);
    if (response.status !== 401) return response;
    await response.body?.cancel().catch(() => undefined);
    tokens.invalidate(token);
    return send(await tokens.token());
  }) as typeof fetch;
}

/** Adds an API key query parameter to a URL from the environment or the file. */
export function withAuthQuery(url: URL, auth: ResolvedHttpAuth | undefined): URL {
  if (!auth?.query) return url;
  const out = new URL(url.href);
  out.searchParams.set(auth.query[0], auth.query[1]);
  return out;
}
