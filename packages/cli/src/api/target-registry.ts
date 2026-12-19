import { CONFIG_LIMITS } from "@0/engine";
import type { SharedChatTarget, TargetRegistry } from "./types.js";

const sharedKeys = ["kind", "endpointEnv", "modelEnv", "timeoutSeconds"];
const localKeys = ["endpointEnv", "modelEnv", "timeoutSeconds", "apiKeyEnv"];
const reference = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*@v?\d+(?:\.\d+){0,2}$/;
const variable = /^[A-Z_][A-Z0-9_]{0,63}$/;

// Never interpolate supplied values in diagnostics. Misconfigured callers might have pasted a credential.
function plain(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new TypeError("Expected a plain target registry mapping.");
  }
}

function checkFields(value: Record<string, unknown>, allowed: readonly string[]) {
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key))) throw new TypeError("Unsupported target field. Credentials must be local environment references.");
  for (const key of ["endpointEnv", "modelEnv", "apiKeyEnv"] as const) {
    const field = value[key];
    if (Object.hasOwn(value, key) && (typeof field !== "string" || !variable.test(field))) {
      throw new TypeError(`${key} must be an uppercase environment variable name.`);
    }
  }
  const timeout = value["timeoutSeconds"];
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > CONFIG_LIMITS.timeout)) {
    throw new TypeError(`timeoutSeconds must be an integer from 1 to ${CONFIG_LIMITS.timeout}.`);
  }
}

export function localTargets(entries: Readonly<Record<string, SharedChatTarget>>): TargetRegistry {
  plain(entries);
  const snapshot = new Map<string, SharedChatTarget>();
  for (const [ref, entry] of Object.entries(entries)) {
    if (ref.length > CONFIG_LIMITS.name || !reference.test(ref)) throw new TypeError("Expected a pinned target such as support@1.0.0.");
    plain(entry);
    const copy = { ...entry };
    checkFields(copy, sharedKeys);
    if (copy.kind !== "chat" || !copy.endpointEnv || !copy.modelEnv) throw new TypeError("A shared chat target requires kind, endpointEnv and modelEnv.");
    snapshot.set(ref, copy);
  }
  return {
    resolve(ref, overrides = {}) {
      const entry = snapshot.get(ref);
      if (!entry) throw new TypeError("Unknown target version. Use an exact registered reference.");
      plain(overrides);
      const local = { ...overrides };
      checkFields(local, localKeys);
      return { ...entry, ...local, name: ref };
    },
  };
}
