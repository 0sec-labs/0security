/** Outbound webhooks on the Notifications page: the console API's shapes and the labels the page shows. */

export const WEBHOOKS_PATH = "/api/console/outbound-webhooks";

export const WEBHOOK_EVENT_LABELS: Record<string, string> = {
  "finding.created": "Finding created",
  "finding.status_changed": "Finding status changed",
  "finding.severity_changed": "Finding severity changed",
  "finding.comment_added": "Comment on a red-team result",
  "redteam.run_finished": "Red-team run finished",
  "redteam.regression": "Red-team regression",
};
export const webhookEventLabel = (event: string): string => WEBHOOK_EVENT_LABELS[event] ?? event;

export interface OutboundWebhook { id: string; name: string; url: string; events: string[]; enabled: boolean; createdAt: string; updatedAt: string; secretCreatedAt: string }
export interface WebhooksResponse { webhooks: OutboundWebhook[]; events: string[] }
export interface DeliveryAttempt { at: string; status?: number; error?: string; durationMs: number }
export interface WebhookDelivery { id: string; webhookId: string; webhookName: string; url: string; eventId: string; eventType: string; ok: boolean; attempts: DeliveryAttempt[]; finishedAt: string }

export const webhookPath = (id: string, action?: "rotate" | "test"): string => `${WEBHOOKS_PATH}/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
export const deliveriesPath = (id: string, limit = 10): string => `${WEBHOOKS_PATH}/deliveries?webhook=${encodeURIComponent(id)}&limit=${limit}`;

/** One line for a delivery: what was sent and how it ended. */
export function deliverySummary(delivery: WebhookDelivery): string {
  const last = delivery.attempts.at(-1);
  const outcome = delivery.ok ? `delivered (HTTP ${last?.status})` : `failed: ${last?.error ?? `HTTP ${last?.status ?? "?"}`}`;
  const tries = delivery.attempts.length > 1 ? ` after ${delivery.attempts.length} tries` : "";
  return `${webhookEventLabel(delivery.eventType === "webhook.test" ? "Test event" : delivery.eventType)} ${outcome}${tries}`;
}

/** Checks the form before sending, with the same URL rule the server applies. Returns the problem or null. */
export function webhookFormProblem(input: { name: string; url: string; events: readonly string[] }): string | null {
  if (!input.name.trim()) return "Give the webhook a name.";
  let url: URL;
  try { url = new URL(input.url.trim()); } catch { return "Enter the endpoint URL."; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return "Use an https URL (plain http only to localhost).";
  if (url.username || url.password) return "Leave the user name and password out of the URL.";
  if (!input.events.length) return "Pick at least one event.";
  return null;
}
