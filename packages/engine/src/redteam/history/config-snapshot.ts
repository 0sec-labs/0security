/**
 * The config snapshot a saved run keeps: the redteam.yaml the run read, as plain data (comments and anchors gone), so a run can
 * later show and export exactly which settings produced it. redteam.yaml only holds the NAMES of environment variables, never their
 * values; on top of that, a key that looks like a secret (`apiKey`, `password`, `token`, ...) has its value masked, unless it is an
 * `...Env` name key. The store redacts every string again when it writes the run.
 */
import { parse, stringify } from "yaml";

/** Largest config text that is snapshotted; larger files are skipped (the run is still stored). */
export const MAX_SNAPSHOT_TEXT = 512 * 1024;
const MAX_DEPTH = 40;
const SECRET_KEY = /api[_-]?key|password|passwd|secret|token|credential|private[_-]?key|authorization|cookie/i;
/** Keys whose value is the name of an environment variable (or a list of names): safe to keep. */
const NAME_KEY = /Envs?$|^env$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of `value` where every value under a secret-looking key is "***". Only plain JSON data survives. */
export function maskSecretValues(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value)) return value.map(item => maskSecretValues(item, depth + 1));
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "__proto__") continue;
      out[key] = SECRET_KEY.test(key) && !NAME_KEY.test(key) && item !== null && typeof item !== "boolean" ? "***" : maskSecretValues(item, depth + 1);
    }
    return out;
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null ? value : undefined;
}

/**
 * The snapshot of one config file's text: the parsed YAML (or JSON) with secret-looking values masked. Undefined when the text is
 * too large, does not parse or is not a mapping; the caller then stores the run without a snapshot.
 */
export function configSnapshot(text: string): Record<string, unknown> | undefined {
  if (text.length > MAX_SNAPSHOT_TEXT) return undefined;
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); } catch { return undefined; }
  const masked = maskSecretValues(raw);
  return isObject(masked) ? masked : undefined;
}

/** A snapshot as YAML text, for the console's View config dialog and the `config` export. */
export const renderConfigYaml = (snapshot: Record<string, unknown>): string => stringify(snapshot, { lineWidth: 0, aliasDuplicateObjects: false });
