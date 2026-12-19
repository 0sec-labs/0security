import type { EvalCell, EvalsConfig } from "@0/engine";
import { redact } from "./redteam-run.js";

type Gateway = NonNullable<EvalCell["gateway"]>;

/** Used at both the transport and viewer boundaries. Never persist a raw response object. */
export function safeGateway(raw: unknown, bearer?: string): Pick<EvalCell, "gateway"> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const fields = raw as Record<string, unknown>;
  const gateway: Gateway = {};
  for (const field of ["deployment", "requestId"] as const) {
    const value = fields[field];
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(value)) continue;
    if ((bearer && value.includes(bearer)) || value.includes("://") || redact(value, "") !== value || /\beyJ[\w-]+\./.test(value)) continue;
    gateway[field] = value;
  }
  const count = fields["fallbacks"];
  if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 10_000) gateway.fallbacks = count;
  return Object.keys(gateway).length ? { gateway } : {};
}

export function gatewayMetadata(fields: EvalsConfig["gatewayMetadata"], headers: Headers, body: unknown, bearer?: string): Pick<EvalCell, "gateway" | "costUsd"> {
  if (!fields?.length) return {};
  const selected: Record<string, unknown> = {};
  if (fields.includes("deployment")) selected["deployment"] = headers.get("x-model-deployment") ?? (body as { model?: unknown } | null)?.model;
  if (fields.includes("requestId")) selected["requestId"] = headers.get("x-request-id") ?? headers.get("x-litellm-call-id");
  const number = (value: string | null) => value && value.length <= 32 && value !== bearer && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : undefined;
  if (fields.includes("fallbacks")) selected["fallbacks"] = number(headers.get("x-fallback-count") ?? headers.get("x-litellm-attempted-fallbacks"));
  const cost = fields.includes("costUsd") ? number(headers.get("x-response-cost-usd") ?? headers.get("x-litellm-response-cost")) : undefined;
  return { ...safeGateway(selected, bearer), ...(cost !== undefined && cost <= 1_000_000 ? { costUsd: cost } : {}) };
}
