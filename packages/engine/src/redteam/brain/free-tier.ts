/**
 * The free tier of 0security Cloud (hosted generation): sign up with an email address, confirm the code that arrives by mail, get a bearer token with a
 * monthly limit. Only the email address and the code are sent, to the origin of the 0security Cloud URL; the token is stored by the caller.
 */
import { brainUrl, cleanDetail } from "./client.js";

export interface FreeTierDeps { fetch(url: string, init: RequestInit): Promise<Response> }
export interface FreeAccount { token: string; monthlyLimit?: number }

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const CODE = /^[A-Za-z0-9-]{4,32}$/;
const MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 30_000;

export class FreeTierError extends Error { constructor(message: string, readonly status?: number) { super(message); } }

/** The free-tier endpoint next to the generation endpoint: same origin, fixed path. */
export function freeTierUrl(brain: string, step: "signup" | "verify"): string {
  return new URL(`/v1/free/${step}`, brainUrl(brain).origin).toString();
}

export function validEmail(email: string): boolean { return email.length <= 254 && EMAIL.test(email); }

async function post(url: string, body: unknown, deps: FreeTierDeps): Promise<{ status: number; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await deps.fetch(url, { method: "POST", redirect: "manual", signal: controller.signal, body: JSON.stringify(body), headers: { "content-type": "application/json", accept: "application/json" } });
    if (response.status >= 300 && response.status < 400) throw new FreeTierError("the server answered with a redirect, which is refused", response.status);
    const text = (await response.text()).slice(0, MAX_BYTES);
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: response.status, json };
  } catch (error) {
    if (error instanceof FreeTierError) throw error;
    throw new FreeTierError(controller.signal.aborted ? "no answer within 30 seconds" : cleanDetail(error instanceof Error ? error.message : String(error)));
  } finally { clearTimeout(timer); }
}

const serverMessage = (json: unknown): string => {
  const message = typeof json === "object" && json !== null ? (json as { message?: unknown; error?: unknown }).message ?? (json as { error?: unknown }).error : undefined;
  return typeof message === "string" ? `: ${cleanDetail(message, 200)}` : "";
};

/** Asks the brain to mail a verification code. Resolves when the server accepted the request (any 2xx). */
export async function freeSignup(brain: string, email: string, deps: FreeTierDeps): Promise<void> {
  if (!validEmail(email)) throw new FreeTierError("that does not look like an email address");
  const { status, json } = await post(freeTierUrl(brain, "signup"), { email }, deps);
  if (status < 200 || status >= 300) throw new FreeTierError(`sign-up was refused (HTTP ${status})${serverMessage(json)}`, status);
}

/** Trades the mailed code for a free-tier token. */
export async function freeVerify(brain: string, email: string, code: string, deps: FreeTierDeps): Promise<FreeAccount> {
  if (!validEmail(email)) throw new FreeTierError("that does not look like an email address");
  if (!CODE.test(code.trim())) throw new FreeTierError("the code should be 4 to 32 letters, digits or dashes");
  const { status, json } = await post(freeTierUrl(brain, "verify"), { email, code: code.trim() }, deps);
  if (status < 200 || status >= 300) throw new FreeTierError(`the code was not accepted (HTTP ${status})${serverMessage(json)}`, status);
  const body = typeof json === "object" && json !== null ? json as { token?: unknown; monthlyLimit?: unknown } : {};
  if (typeof body.token !== "string" || !/^[\x21-\x7e]{16,512}$/.test(body.token)) throw new FreeTierError("the server answered without a usable token");
  const limit = typeof body.monthlyLimit === "number" && Number.isInteger(body.monthlyLimit) && body.monthlyLimit >= 0 ? body.monthlyLimit : undefined;
  return { token: body.token, ...(limit !== undefined ? { monthlyLimit: limit } : {}) };
}

export { parseUsageHeader } from "./client.js";
