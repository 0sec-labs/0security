/**
 * Ownership proof for `0 findings verify --live`: before any replay, fetch a well-known file from the origin and
 * require it to hold the token the operator named. It proves control of a path on that origin; it does not prove the
 * app is safe to test. The token is read from the environment, compared in constant time and never written anywhere.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { ProbeScopeError } from "@0/engine";

/** Example token variable: ZERO_LIVE_PROOF_ACME. */
export const PROOF_PATH = "/.well-known/0security-live-verify.txt";
/** A token is short; a larger body is refused instead of read. */
export const PROOF_MAX_BYTES = 256;
const PROOF_TIMEOUT_MS = 10_000;

export interface OwnershipProof { kind: "well-known"; tokenEnv: string }

export type NetworkClass = "loopback" | "private" | "public";

/**
 * Is a proof needed for this run? Never for `local`. `production` always, and `--skip-ownership-proof` does not waive
 * it. `preview` and `staging` on a public host need one unless the operator skips it for this run.
 */
export function proofRequired(kind: string, network: NetworkClass, skip: boolean): boolean {
  if (kind === "local") return false;
  if (kind === "production") return true;
  return network === "public" && !skip;
}

export type ProofResult = { ok: true } | { ok: false; reason: string; requests: number };

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/** Fetch the well-known file through the scoped fetch and compare it with the token. The reasons never quote either. */
export async function checkOwnershipProof(origin: string, proof: OwnershipProof, fetcher: typeof fetch, env: NodeJS.ProcessEnv): Promise<ProofResult> {
  const token = env[proof.tokenEnv];
  if (token === undefined || token.trim() === "") return { ok: false, reason: `ownership proof: the environment variable ${proof.tokenEnv} is not set`, requests: 0 };
  const where = `${origin}${PROOF_PATH}`;
  let status: number;
  let bytes: Uint8Array;
  try {
    const response = await fetcher(where, { method: "GET", signal: AbortSignal.timeout(PROOF_TIMEOUT_MS) });
    status = response.status;
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    const why = error instanceof ProbeScopeError ? error.message : `unreachable: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    return { ok: false, reason: `ownership proof: could not fetch ${PROOF_PATH}: ${why}`, requests: 1 };
  }
  if (status !== 200) return { ok: false, reason: `ownership proof: ${PROOF_PATH} answered ${status}; serve the token there`, requests: 1 };
  if (bytes.byteLength > PROOF_MAX_BYTES) return { ok: false, reason: `ownership proof: ${PROOF_PATH} is larger than ${PROOF_MAX_BYTES} bytes`, requests: 1 };
  const served = new TextDecoder().decode(bytes).trim();
  if (!timingSafeEqual(digest(served), digest(token.trim()))) return { ok: false, reason: `ownership proof: the body of ${PROOF_PATH} does not match the token in ${proof.tokenEnv}`, requests: 1 };
  return { ok: true };
}
