/**
 * `webhooks:` in redteam.yaml: after `redteam run --config` finishes, POST a signed event to the operator's own endpoint
 * (a run summary, and the regressions against the previous saved run). Off by default: without the key nothing is sent.
 * The URL and the signing secret are both NAMES of environment variables, never values, so the file can be committed.
 * Signing and the envelope are in findings-events/webhook.ts; delivery with retries is in the CLI.
 */
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from "../../findings-events/webhook.js";

export const REDTEAM_WEBHOOK_EVENTS = ["redteam.run_finished", "redteam.regression"] as const satisfies readonly WebhookEventType[];
export type RedteamWebhookEvent = (typeof REDTEAM_WEBHOOK_EVENTS)[number];

export interface RedteamWebhookSpec {
  /** Names the variable holding the endpoint URL. */
  urlEnv: string;
  /** Names the variable holding the HMAC-SHA256 signing secret. */
  secretEnv: string;
  /** Default: both events. */
  events: RedteamWebhookEvent[];
  /** Tries per event, the first included. Default 4. */
  attempts?: number;
  timeoutSeconds?: number;
}

export const REDTEAM_WEBHOOK_LIMITS = { entries: 10, attempts: 8, timeoutSeconds: 60 } as const;
const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEYS = ["urlEnv", "secretEnv", "events", "attempts", "timeoutSeconds"];
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks the `webhooks:` list. Problems are pushed as `path: message`, like the rest of redteam.yaml. */
export function validateRedteamWebhooks(raw: unknown, problems: string[], where = "webhooks"): RedteamWebhookSpec[] | undefined {
  const before = problems.length;
  if (!Array.isArray(raw)) { problems.push(`${where}: must be a list`); return undefined; }
  if (raw.length > REDTEAM_WEBHOOK_LIMITS.entries) problems.push(`${where}: has more than ${REDTEAM_WEBHOOK_LIMITS.entries} entries`);
  const out: RedteamWebhookSpec[] = [];
  raw.slice(0, REDTEAM_WEBHOOK_LIMITS.entries).forEach((item, index) => {
    const path = `${where}[${index}]`;
    if (!isObject(item)) { problems.push(`${path}: must be a mapping`); return; }
    for (const key of Object.keys(item)) if (!KEYS.includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed: ${KEYS.join(", ")})${key === "url" || key === "secret" ? `; use ${key}Env and set the value in that environment variable` : ""}`);
    for (const key of ["urlEnv", "secretEnv"] as const) if (typeof item[key] !== "string" || !ENV.test(item[key] as string)) problems.push(`${path}.${key}: must be an environment variable name such as ${key === "urlEnv" ? "REDTEAM_WEBHOOK_URL" : "REDTEAM_WEBHOOK_SECRET"}`);
    let events: RedteamWebhookEvent[] = [...REDTEAM_WEBHOOK_EVENTS];
    if (item["events"] !== undefined) {
      if (!Array.isArray(item["events"]) || item["events"].length === 0) problems.push(`${path}.events: must be a non-empty list`);
      else {
        for (const event of item["events"]) {
          if (!(REDTEAM_WEBHOOK_EVENTS as readonly unknown[]).includes(event)) {
            const other = (WEBHOOK_EVENT_TYPES as readonly unknown[]).includes(event) ? " (finding events are subscribed in the console, under Settings > Notifications > Webhooks)" : "";
            problems.push(`${path}.events: ${String(event).slice(0, 40)} is not one of ${REDTEAM_WEBHOOK_EVENTS.join(", ")}${other}`);
          }
        }
        events = [...new Set(item["events"] as RedteamWebhookEvent[])];
      }
    }
    const whole = (key: string, min: number, max: number) => {
      const value = item[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)) problems.push(`${path}.${key}: must be a whole number from ${min} to ${max}`);
    };
    whole("attempts", 1, REDTEAM_WEBHOOK_LIMITS.attempts); whole("timeoutSeconds", 1, REDTEAM_WEBHOOK_LIMITS.timeoutSeconds);
    out.push({
      urlEnv: item["urlEnv"] as string, secretEnv: item["secretEnv"] as string, events,
      ...(item["attempts"] !== undefined ? { attempts: item["attempts"] as number } : {}),
      ...(item["timeoutSeconds"] !== undefined ? { timeoutSeconds: item["timeoutSeconds"] as number } : {}),
    });
  });
  return problems.length > before ? undefined : out;
}
