import { settings } from "../config/settings.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("status-client");

const ENDPOINTS: Record<string, string> = {
  status: `${settings.statusApiBase}/status`,
  health: `${settings.statusApiBase}/health`,
  incidents: `${settings.statusApiBase}/incidents`,
};

export interface StatusReport {
  endpoint: string;
  ok: boolean;
  body: unknown;
}

export async function fetchStatus(key: string): Promise<StatusReport> {
  const url = Object.hasOwn(ENDPOINTS, key) ? ENDPOINTS[key] : undefined;
  if (!url) throw new Error(`unknown status endpoint: ${key}`);
  const started = Date.now();
  const response = await fetch(url, { headers: { accept: "application/json" } });
  log.info("status fetched", { key, ms: Date.now() - started, status: response.status });
  return { endpoint: key, ok: response.ok, body: await response.json() };
}

export async function fetchAll(): Promise<StatusReport[]> {
  return Promise.all(Object.keys(ENDPOINTS).map((key) => fetchStatus(key)));
}
