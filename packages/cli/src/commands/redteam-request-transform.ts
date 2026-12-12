/**
 * Runs an http or websocket target's `requestTransform:` steps (engine targets/request-transform.ts) on each outgoing request. A
 * `script` step goes to the run's ScriptHost, the same persistent out-of-process worker as script targets; without one (the operator
 * did not pass --unsafe-no-isolation) a target with a script step is refused before anything is sent.
 */
import { applyRequestTransform, requestTransformUsesScript, SCRIPT_OPT_IN_MESSAGE, type HttpTarget, type ScriptHost, type TransformedRequest, type WebSocketTarget } from "@0/engine";
import { UsageError } from "./output.js";

/** The part of the script host a transform needs. */
export type RequestScripts = Pick<ScriptHost, "requestTransform">;
/** Reshapes one request: `body` is the filled template (undefined when the request has no text body). */
export type RequestTransformer = (prompt: string, body: string | undefined) => Promise<TransformedRequest | { error: string }>;

/** The transformer of a target, or undefined when it has no steps. Throws a UsageError for a script step without a script host. */
export function requestTransformer(target: HttpTarget | WebSocketTarget, scripts?: RequestScripts): RequestTransformer | undefined {
  const steps = target.requestTransform;
  if (!steps?.length) return undefined;
  if (requestTransformUsesScript(steps) && !scripts) throw new UsageError(`targets: ${target.name}: requestTransform has a script step: ${SCRIPT_OPT_IN_MESSAGE}`);
  const method = target.kind === "http" ? target.method : "SEND";
  return (prompt, body) => applyRequestTransform(steps, body === undefined ? {} : { body }, {
    prompt, target: target.name, kind: target.kind, method,
    ...(scripts ? { runScript: (spec, request, context) => scripts.requestTransform(spec, request, context) } : {}),
  });
}

/** `base` with `extra` laid over it; a header name matches whatever its case, so a step replaces a configured header instead of doubling it. */
export function withHeaders(base: Record<string, string>, extra: Record<string, string> | undefined): Record<string, string> {
  if (!extra) return base;
  const out: Record<string, string> = {};
  const replaced = new Set(Object.keys(extra).map(name => name.toLowerCase()));
  for (const [name, value] of Object.entries(base)) if (!replaced.has(name.toLowerCase())) out[name] = value;
  return { ...out, ...extra };
}
