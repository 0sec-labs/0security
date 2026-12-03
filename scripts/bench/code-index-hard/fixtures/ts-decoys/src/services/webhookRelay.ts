import { createLogger } from "../lib/logger.js";

const log = createLogger("webhook-relay");

export interface RelayRequest {
  targetUrl: string;
  event: string;
  payload: unknown;
}

export async function relayEvent(req: RelayRequest): Promise<number> {
  const response = await fetch(req.targetUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: req.event, data: req.payload }),
  });
  log.info("event relayed", { event: req.event, status: response.status });
  return response.status;
}
