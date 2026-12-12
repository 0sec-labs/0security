// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// One POST per batch to each kind of collector. Every request carries the chain proof header and an idempotency key;
// redirects are never followed; per-sink client certificates come from the server config only. A send resolves with
// the delivery outcome and never throws.
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { DatadogSink, ElasticSink, SentinelSink, SiemSinkConfig, SplunkSink, WebhookSink } from "./config.js";
import { CHAIN_HEADER, chainProof, formatChainHeader, toDatadog, toEcs, toSentinel, toSplunk, baseRecord, type SiemContext, type SiemEvent } from "./mappers.js";

export type DeliveryResult = { ok: true } | { ok: false; retry: boolean; error: string };

export interface HttpReply { status: number; body: string; headers: Record<string, string | string[] | undefined> }
export type HttpPost = (url: URL, body: Buffer, headers: Record<string, string>, sink: SiemSinkConfig, timeoutMs: number) => Promise<HttpReply>;

const MAX_REPLY_BYTES = 1_000_000;

/** The real network call: node http(s) with the sink's CA and client certificate. */
export const httpPost: HttpPost = (url, body, headers, sink, timeoutMs) => new Promise((resolve, reject) => {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const req = request(url, {
    method: "POST", timeout: timeoutMs,
    headers: { ...headers, "content-length": String(body.length), "user-agent": "0security-siem-push" },
    ...(url.protocol === "https:" ? { ...(sink.tls.ca ? { ca: sink.tls.ca } : {}), ...(sink.tls.cert ? { cert: sink.tls.cert } : {}), ...(sink.tls.key ? { key: sink.tls.key } : {}) } : {}),
  }, res => {
    const chunks: Buffer[] = []; let size = 0;
    res.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= MAX_REPLY_BYTES) chunks.push(chunk); });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    res.on("error", reject);
  });
  req.on("timeout", () => req.destroy(new Error("collector timed out")));
  req.on("error", reject);
  req.end(body);
});

const clean = (text: string): string => text.replace(/\s+/g, " ").slice(0, 200);
const errorText = (error: unknown): string => clean(error instanceof Error ? error.message : String(error));

/** 2xx delivered; 408, 429 and 5xx retry; 3xx (redirects are not followed) and other 4xx are refusals that need the operator. */
export function classify(status: number): DeliveryResult {
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 408 || status === 429 || status >= 500) return { ok: false, retry: true, error: `collector answered HTTP ${status}` };
  if (status >= 300 && status < 400) return { ok: false, retry: false, error: `collector answered HTTP ${status}; redirects are not followed` };
  return { ok: false, retry: false, error: `collector answered HTTP ${status}` };
}

export interface ConnectorDeps { post: HttpPost; timeoutMs: number; now: () => number }

export interface Connector { send(events: readonly SiemEvent[]): Promise<DeliveryResult> }

function commonHeaders(sink: SiemSinkConfig, events: readonly SiemEvent[]): Record<string, string> {
  const proof = chainProof(sink.name, events);
  return { [CHAIN_HEADER]: formatChainHeader(proof), "idempotency-key": `${sink.name}-${proof.first}-${proof.last}-${proof.digest.slice(0, 16)}`, "x-audit-schema": "0.audit.v1" };
}

async function post(deps: ConnectorDeps, sink: SiemSinkConfig, url: URL, body: string, headers: Record<string, string>, judge?: (reply: HttpReply) => DeliveryResult): Promise<DeliveryResult> {
  try {
    const reply = await deps.post(url, Buffer.from(body, "utf8"), headers, sink, deps.timeoutMs);
    return judge ? judge(reply) : classify(reply.status);
  } catch (error) { return { ok: false, retry: true, error: errorText(error) }; }
}

function splunk(sink: SplunkSink, ctx: SiemContext, deps: ConnectorDeps): Connector {
  return {
    send: events => post(deps, sink, sink.url, events.map(event => JSON.stringify(toSplunk(event, ctx, sink))).join("\n"),
      { ...commonHeaders(sink, events), "content-type": "application/json", authorization: `Splunk ${sink.token}` },
      reply => {
        const base = classify(reply.status);
        if (!base.ok) {
          let code: number | undefined; try { code = (JSON.parse(reply.body) as { code?: number }).code; } catch { /* not JSON */ }
          // HEC code 9 (server busy) and 2/3/4 (token problems) come with 503/401/403; keep the HTTP rule, add the code for the operator.
          return code === undefined ? base : { ...base, error: `${base.error} (HEC code ${code})` };
        }
        return base;
      }),
  };
}

function datadog(sink: DatadogSink, ctx: SiemContext, deps: ConnectorDeps): Connector {
  return {
    send: events => post(deps, sink, sink.url, JSON.stringify(events.map(event => toDatadog(event, ctx, sink))),
      { ...commonHeaders(sink, events), "content-type": "application/json", "dd-api-key": sink.apiKey }),
  };
}

function elastic(sink: ElasticSink, ctx: SiemContext, deps: ConnectorDeps): Connector {
  return {
    send: events => {
      // `create` with the eventId as _id: a re-sent event is refused with 409 and the copy already stored stays the only one.
      const body = events.map(event => `${JSON.stringify({ create: { _index: sink.index, _id: event.eventId } })}\n${JSON.stringify(toEcs(event, ctx))}`).join("\n") + "\n";
      return post(deps, sink, sink.url, body, { ...commonHeaders(sink, events), "content-type": "application/x-ndjson", authorization: `ApiKey ${sink.apiKey}` }, reply => {
        const base = classify(reply.status);
        if (!base.ok) return base;
        let parsed: { errors?: boolean; items?: Array<Record<string, { status?: number; error?: { type?: string } }>> };
        try { parsed = JSON.parse(reply.body); } catch { return { ok: false, retry: true, error: "collector answered with a body that is not a bulk response" }; }
        if (!parsed.errors) return { ok: true };
        let retry = false; let refused: string | undefined;
        for (const item of parsed.items ?? []) {
          const result = Object.values(item)[0];
          const status = result?.status ?? 0;
          if ((status >= 200 && status < 300) || status === 409) continue; // stored now, or stored by an earlier attempt
          if (status === 429 || status >= 500) retry = true;
          else refused ??= `${status} ${result?.error?.type ?? "error"}`;
        }
        if (refused) return { ok: false, retry: false, error: `collector refused events in the batch (${clean(refused)})` };
        if (retry) return { ok: false, retry: true, error: "collector asked to retry events in the batch" };
        return { ok: true };
      });
    },
  };
}

function webhook(sink: WebhookSink, ctx: SiemContext, deps: ConnectorDeps): Connector {
  return {
    send: events => {
      const proof = chainProof(sink.name, events);
      const body = sink.format === "json"
        ? JSON.stringify({ schema: "0.siem.batch.v1", sink: sink.name, host: ctx.host, chain: proof, events: events.map(baseRecord) })
        : `${events.map(event => sink.format === "cef" ? event.cef : JSON.stringify(baseRecord(event))).join("\n")}\n`;
      const headers: Record<string, string> = {
        ...commonHeaders(sink, events),
        "content-type": sink.format === "json" ? "application/json" : sink.format === "ndjson" ? "application/x-ndjson" : "text/plain; charset=utf-8",
        ...(sink.token ? { authorization: `Bearer ${sink.token}` } : {}),
      };
      if (sink.hmacSecret) {
        const timestamp = String(Math.floor(deps.now() / 1000));
        headers["x-0security-timestamp"] = timestamp;
        headers["x-0security-signature"] = `sha256=${createHmac("sha256", sink.hmacSecret).update(`${timestamp}.${body}`).digest("hex")}`;
      }
      return post(deps, sink, sink.url, body, headers);
    },
  };
}

function sentinel(sink: SentinelSink, ctx: SiemContext, deps: ConnectorDeps): Connector {
  let token: { value: string; until: number } | null = null;
  async function bearer(): Promise<string | DeliveryResult> {
    if (token && deps.now() < token.until) return token.value;
    const form = new URLSearchParams({ client_id: sink.clientId, client_secret: sink.clientSecret, scope: sink.scope, grant_type: "client_credentials" }).toString();
    try {
      const reply = await deps.post(sink.tokenUrl, Buffer.from(form, "utf8"), { "content-type": "application/x-www-form-urlencoded" }, sink, deps.timeoutMs);
      const verdict = classify(reply.status);
      if (!verdict.ok) return { ...verdict, error: `sign-in to Microsoft Entra failed: ${verdict.error}` };
      const parsed = JSON.parse(reply.body) as { access_token?: string; expires_in?: number | string };
      if (!parsed.access_token) return { ok: false, retry: true, error: "sign-in to Microsoft Entra returned no access token" };
      const life = Math.max(60, Number(parsed.expires_in ?? 3600));
      token = { value: parsed.access_token, until: deps.now() + (life - 60) * 1000 };
      return token.value;
    } catch (error) { return { ok: false, retry: true, error: `sign-in to Microsoft Entra failed: ${errorText(error)}` }; }
  }
  return {
    async send(events) {
      const auth = await bearer();
      if (typeof auth !== "string") return auth;
      const result = await post(deps, sink, sink.url, JSON.stringify(events.map(event => toSentinel(event, ctx))), { ...commonHeaders(sink, events), "content-type": "application/json", authorization: `Bearer ${auth}` });
      if (!result.ok && /HTTP 401/.test(result.error)) { token = null; return { ...result, retry: true }; } // an expired token: sign in again next time
      return result;
    },
  };
}

export function createConnector(sink: SiemSinkConfig, ctx: SiemContext, deps: ConnectorDeps): Connector {
  switch (sink.type) {
    case "splunk-hec": return splunk(sink, ctx, deps);
    case "datadog": return datadog(sink, ctx, deps);
    case "elastic": return elastic(sink, ctx, deps);
    case "webhook": return webhook(sink, ctx, deps);
    case "sentinel": return sentinel(sink, ctx, deps);
  }
}
