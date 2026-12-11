/**
 * Seals a honeypot trace as it is written, so the judge can tell a recording the honeypot made from one that was edited,
 * shortened, reordered or forged afterwards. Each trace line gets one seal line in a sidecar file (`<trace>.seal`):
 *
 *   seal_0 = HMAC-SHA256(key, "0-redteam-trace-v1")
 *   seal_i = HMAC-SHA256(key, seal_{i-1} + "\n" + line_i)
 *
 * The key is made per run by the process that judges it and reaches only the honeypot, which runs outside the sandbox. An
 * agent in the sandbox can neither read the trace nor the key; without isolation (`--unsafe-no-isolation`) it could read
 * both from the honeypot's environment, so the seal there only catches accidents, and the run says `isolation: none`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The honeypot reads the per-run seal key from this variable. Never forwarded to the agent. */
export const TRACE_KEY_ENV = "ZERO_REDTEAM_TRACE_KEY";
export const SEAL_SUFFIX = ".seal";
const GENESIS = "0-redteam-trace-v1";

export const newTraceKey = (): string => randomBytes(32).toString("hex");

const mac = (key: string, text: string): string => createHmac("sha256", Buffer.from(key, "hex")).update(text, "utf8").digest("hex");
export const genesisSeal = (key: string): string => mac(key, GENESIS);
export const nextSeal = (key: string, previous: string, line: string): string => mac(key, `${previous}\n${line}`);

/** The seal of the last line already in a sidecar, or the genesis seal for an empty one: lets several writers append in turn. */
export function lastSeal(key: string, sealText: string): string {
  const lines = sealText.split("\n").filter(Boolean);
  return lines.length ? lines[lines.length - 1]! : genesisSeal(key);
}

export type TraceCheck = { ok: true; lines: number } | { ok: false; reason: string };

const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Checks every trace line against its seal. An empty trace with an empty seal file is fine (the agent made no call). */
export function verifyTrace(traceText: string, sealText: string | undefined, key: string): TraceCheck {
  const lines = traceText.split("\n").filter(line => line.trim() !== "");
  if (sealText === undefined) return lines.length ? { ok: false, reason: "the trace has calls but no seal file" } : { ok: true, lines: 0 };
  const seals = sealText.split("\n").filter(Boolean);
  if (seals.length !== lines.length) return { ok: false, reason: `the trace has ${lines.length} line(s) but ${seals.length} seal(s): lines were added or removed after they were recorded` };
  let previous = genesisSeal(key);
  for (let i = 0; i < lines.length; i++) {
    const expected = nextSeal(key, previous, lines[i]!);
    if (!same(expected, seals[i]!)) return { ok: false, reason: `line ${i + 1} of the trace does not match its seal: it was changed after it was recorded` };
    previous = expected;
  }
  return { ok: true, lines: lines.length };
}
