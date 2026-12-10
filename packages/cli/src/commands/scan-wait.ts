/** Waiting for a scan thread: poll its status until it finishes, the deadline passes or the console is lost. */
import type { ConsoleClient } from "../console-client.js";
import { emptyStoredReport } from "../scan-report.js";
import type { PassResult } from "./scan.js";
import { asJson, finishedThread, lastAssistantText, type Json } from "./thread-output.js";

/** Configure a fresh defensive console session within its inference deadline. */
export async function configureThreadWorkspace(client: ConsoleClient, path: string, folder: string, deadline: number, signal?: AbortSignal): Promise<boolean> {
  const stopped = () => signal?.aborted || Date.now() >= deadline;
  const close = () => client.request("POST", `${path}/delete`, {}, AbortSignal.timeout(2000)).catch(() => undefined);
  try {
    if (!stopped()) await client.request("PATCH", `${path}/configuration`, { workspacePath: folder });
  } catch (error) {
    await close();
    throw error;
  }
  if (!stopped()) return true;
  await close();
  return false;
}

/** A stopped scan session that never dispatched any review request. */
export function stoppedBeforeDispatch(
  threadId: string, startedAt: string, expected: readonly string[], interrupted: boolean, batchLimitReached: boolean,
): PassResult {
  const batchTimedOut = !interrupted && batchLimitReached;
  return {
    threadId, done: { ...finishedThread({}), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } },
    stored: emptyStoredReport(startedAt), budgetExhausted: false,
    timedOut: !interrupted && !batchTimedOut, batchTimedOut, ...(interrupted ? { interrupted: true } : {}),
    costUsd: 0, toolCalls: "", files: { expected, unopened: expected, rounds: 0 }, children: [],
  };
}

/** Messages and events a status poll asks for. A long thread's full snapshot can pass the transport limit; the status needs only the end. */
const POLL_WINDOW = 20;
/** Consecutive failed status requests before the scan gives up on the console (about a minute with the backoff). */
const MAX_FAILED_POLLS = 12;
function finished(snapshot: Json): boolean {
  const status = asJson(snapshot.session).status;
  return status === "failed" || status === "closed" || status === "waiting"
    || (status === "ready" && (lastAssistantText(snapshot) !== undefined || snapshot.lastOutcome != null));
}

/** Poll a thread until it finishes, the deadline passes (it is then cancelled) or the console is lost for too long. */
export async function waitForThread(client: ConsoleClient, deps: { sleep(ms: number): Promise<void> }, id: string, deadline: number, windowed = false, interrupted?: () => boolean): Promise<{ snapshot: Json; timedOut: boolean; interrupted?: boolean; unsettled?: true }> {
  const path = `/api/console/sessions/${encodeURIComponent(id)}`;
  // A scan's thread can be long: ask for the end of it only (windowed), which holds the status, usage and last reply.
  const poll = windowed ? `${path}?window=${POLL_WINDOW}&workers=summary` : path;
  let snapshot: Json = {};
  let failedPolls = 0;
  const readSnapshot = async () => asJson(asJson(await client.request("GET", poll)).snapshot);
  for (;;) {
    const stopped = interrupted?.() === true;
    if (stopped || Date.now() >= deadline) {
      await client.request("POST", `${path}/cancel`, {}).catch(() => undefined);
      await deps.sleep(stopped ? 1000 : 2000);
      snapshot = await readSnapshot().catch(() => snapshot);
      return { snapshot, timedOut: !stopped, ...(stopped ? { interrupted: true } : {}),
        ...(finished(snapshot) ? {} : { unsettled: true }) };
    }
    await deps.sleep(1000);
    try {
      snapshot = await readSnapshot();
      failedPolls = 0;
    } catch (error) {
      // A missed status request does not extend the inference deadline.
      if (Date.now() >= deadline || interrupted?.()) continue;
      if (++failedPolls > MAX_FAILED_POLLS) {
        throw new Error(`Lost contact with the console while scanning: ${error instanceof Error ? error.message : String(error)}. The scan may still be running as thread ${id}; its findings are kept (\`0security findings export --scan ${id}\`).`);
      }
      await deps.sleep(Math.min(5000, 1000 * failedPolls, deadline - Date.now()));
      continue;
    }
    if (finished(snapshot)) return { snapshot, timedOut: false };
  }
}
