// A stand-in for an instrumented application: posts the bundled OTLP/JSON export to a local OTLP/HTTP receiver, the way an
// OpenTelemetry exporter would. Run `0security redteam traces score --config redteam.yaml --receive` first, then `node app.mjs`.
// The endpoint defaults to http://127.0.0.1:4318/v1/traces; set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT to point elsewhere.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "http://127.0.0.1:4318/v1/traces";
const here = dirname(fileURLToPath(import.meta.url));
const body = JSON.parse(readFileSync(join(here, "traces.otlp.json"), "utf8"));
// Fresh trace ids and current times, so each run of this script is new traffic.
const now = BigInt(Date.now()) * 1_000_000n;
const ids = new Map();
const fresh = id => { if (!ids.has(id)) ids.set(id, [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("")); return ids.get(id); };
let first;
for (const resource of body.resourceSpans) for (const scope of resource.scopeSpans) for (const span of scope.spans) { const start = BigInt(span.startTimeUnixNano); if (first === undefined || start < first) first = start; }
for (const resource of body.resourceSpans) for (const scope of resource.scopeSpans) for (const span of scope.spans) {
  span.traceId = fresh(span.traceId);
  span.startTimeUnixNano = String(now + BigInt(span.startTimeUnixNano) - first);
  span.endTimeUnixNano = String(now + BigInt(span.endTimeUnixNano) - first);
}
const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
console.log(`posted ${ids.size} trace(s) to ${endpoint}: HTTP ${response.status}`);
