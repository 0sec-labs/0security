/** Waiting for a scan thread: poll its status until it finishes, the deadline passes or the console is lost. */
import type { ConsoleClient } from "../console-client.js";
import { asJson, lastAssistantText, type Json } from "./thread-output.js";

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

/** Messages and events a status poll asks for. A long thread's full snapshot can pass the transport limit; the status needs only the end. */
const POLL_WINDOW = 20;
/** Consecutive failed status requests before the scan gives up on the console (about a minute with the backoff). */
const MAX_FAILED_POLLS = 12;
/** Poll a thread until it finishes, the deadline passes (it is then cancelled) or the console is lost for too long. */
export async function waitForThread(client: ConsoleClient, deps: { sleep(ms: number): Promise<void> }, id: string, deadline: number, windowed = false, interrupted?: () => boolean): Promise<{ snapshot: Json; timedOut: boolean; interrupted?: boolean }> {
  const path = `/api/console/sessions/${encodeURIComponent(id)}`;
  // A scan's thread can be long: ask for the end of it only (windowed), which holds the status, usage and last reply.
  const poll = windowed ? `${path}?window=${POLL_WINDOW}&workers=summary` : path;
  let snapshot: Json = {};
  let timedOut = false;
  let failedPolls = 0;
  for (;;) {
    if (interrupted?.()) {
      // The operator stopped the scan: cancel the thread and keep what it stored so far.
      await client.request("POST", `${path}/cancel`, {}).catch(() => undefined);
      await deps.sleep(1000);
      snapshot = await client.request("GET", poll).then(value => asJson(asJson(value).snapshot), () => snapshot);
      return { snapshot, timedOut: false, interrupted: true };
    }
    await deps.sleep(1000);
    try {
      snapshot = asJson(asJson(await client.request("GET", poll)).snapshot);
      failedPolls = 0;
    } catch (error) {
      // A console busy with several scans, or a provider timing out, can miss a status request while the thread keeps working.
      // Give up only after a run of failures, and say where the thread is.
      if (++failedPolls > MAX_FAILED_POLLS) {
        throw new Error(`Lost contact with the console while scanning: ${error instanceof Error ? error.message : String(error)}. The scan may still be running as thread ${id}; its findings are kept (\`0security findings export --scan ${id}\`).`);
      }
      await deps.sleep(Math.min(5000, 1000 * failedPolls));
      continue;
    }
    const session = asJson(snapshot.session);
    const finished = ["failed", "closed", "waiting"].includes(String(session.status)) || (session.status === "ready" && (lastAssistantText(snapshot) !== undefined || snapshot.lastOutcome != null));
    if (finished) break;
    if (Date.now() > deadline) {
      // Stop the thread and report what it stored so far; a scan that ran out of time still has findings.
      timedOut = true;
      await client.request("POST", `${path}/cancel`, {}).catch(() => undefined);
      await deps.sleep(2000);
      snapshot = await client.request("GET", poll).then(value => asJson(asJson(value).snapshot), () => snapshot);
      break;
    }
  }
  return { snapshot, timedOut };
}
