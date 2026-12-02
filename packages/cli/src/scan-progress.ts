/**
 * The plain lines a batched scan prints around its stop: how long the wait was, what this command spent against its own budget,
 * what the exit code means, and a heartbeat for the steps that print nothing while they work. Pure, so each can be tested.
 */
import { INTERRUPT_EXIT_CODE } from "./scan-stop.js";

const usd = (value: number): string => `$${Number(value.toFixed(4))}`;

/** 3720 seconds as "62 min", 95 seconds as "1 min 35 s", 40 seconds as "40 s". */
export function elapsedText(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  return minutes >= 10 || total % 60 === 0 ? `${minutes} min` : `${minutes} min ${total % 60} s`;
}

/** What the exit code means for a run that did not finish everything: 3 for a partial scan, 130 or 143 when a signal stopped it. */
export function exitMeaning(input: { code: number; signal?: string | undefined; notReviewed: number; total: number }): string {
  const covers = `${input.notReviewed} of ${input.total} batches are not reviewed, so the findings cover only the reviewed part.`;
  const signalCode = input.signal !== undefined ? INTERRUPT_EXIT_CODE[input.signal] : undefined;
  if (signalCode !== undefined) return ` Exit ${signalCode} = stopped by ${input.signal} (128 plus the signal number), not a failure: ${covers}`;
  return input.code === 3 ? ` Exit 3 = partial: the scan did not fail, but ${covers}` : "";
}

/**
 * The spend line. `--budget` belongs to one command, so the line says how much of this command's budget is left and, when
 * earlier runs spent money too, what the scan has cost in all.
 */
export function spendLine(input: { commandUsd: number; budgetUsd: number; scanUsd?: number | undefined; reviewed: number; total: number; elapsedSeconds: number; exit: string }): string {
  const left = Math.max(0, input.budgetUsd - input.commandUsd);
  const earlier = input.scanUsd !== undefined ? input.scanUsd - input.commandUsd : 0;
  const scan = input.scanUsd !== undefined && earlier > 0.00005 ? `; ${usd(input.scanUsd)} in all runs of this scan (${usd(earlier)} in earlier runs)` : "";
  return `Spent ${usd(input.commandUsd)} of the ${usd(input.budgetUsd)} budget of this command (${usd(left)} left in it; --budget is for one command, not the whole scan)${scan}; ${input.reviewed} of ${input.total} batches reviewed; took ${elapsedText(input.elapsedSeconds)}.${input.exit}`;
}

/** Run `work` and print `describe()` every `everyMs` while it has not finished, so a step that prints nothing is not mistaken for a hang. */
export async function withHeartbeat<T>(log: (text: string) => void, describe: () => string, work: () => Promise<T>, everyMs = 60_000): Promise<T> {
  const timer = everyMs > 0 ? setInterval(() => log(`still working: ${describe()}`), everyMs) : undefined;
  timer?.unref?.();
  try { return await work(); } finally { if (timer) clearInterval(timer); }
}
