import { relayEvent } from "../services/webhookRelay.js";

export async function handleTestWebhook(body: { url?: string; event?: string }): Promise<{ status: number }> {
  if (!body.url || !body.event) throw new Error("url and event are required");
  const status = await relayEvent({ targetUrl: body.url, event: body.event, payload: { ping: true } });
  return { status };
}
