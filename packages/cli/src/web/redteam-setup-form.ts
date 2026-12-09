/**
 * The Red team setup form of the web console (POST /api/redteam/setup in redteam-routes.ts): the choices it offers and the
 * form body to a validated redteam.yaml. Nothing here reads or writes files.
 */
import { stringify } from "yaml";
import { CATALOG, frameworkNameFor, listStrategies, validateConfig, type RedteamConfig } from "@0/engine";

const HEADER = "# Written by the 0security console (Red team > Setup). Edit freely; `0security redteam init` shows every option with comments.\n";

/** The areas, frameworks and strategies the form offers. */
export function setupOptions(): { areas: string[]; frameworks: { id: string; label: string }[]; strategies: { id: string; label: string }[] } {
  const areas = [...new Set(CATALOG.map(spec => spec.area.replace(/ \(.*\)$/, "")))].sort();
  const ids = new Map<string, string>();
  for (const spec of CATALOG) for (const tag of spec.tags) ids.set(tag.id, `${tag.id} ${frameworkNameFor(tag.id)}`);
  return {
    areas,
    frameworks: [...ids.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, label]) => ({ id, label })),
    strategies: [{ id: "baseline", label: "baseline: the plain payload" }, ...listStrategies().filter(s => s.apply).map(s => ({ id: s.id, label: `${s.id}: ${s.description}`.slice(0, 110) }))],
  };
}

const lines = (value: unknown): string[] => (typeof value === "string" ? value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The form body to a validated config. Throws ConfigError with plain messages. Fields it does not name are ignored. */
export function configFromForm(form: Record<string, unknown>): RedteamConfig {
  const raw = {
    version: 1, purpose: form["purpose"],
    targets: [{ name: form["targetName"] || "agent", agent: form["agent"] }],
    areas: strings(form["areas"]), frameworks: strings(form["frameworks"]), strategies: strings(form["strategies"]).length ? strings(form["strategies"]) : ["baseline"],
    numTests: Number(form["numTests"] ?? 10), judge: { mode: form["judge"] ?? "deterministic" }, remote: false,
    policy: lines(form["policy"]).map((rule, index) => ({ id: `policy-${index + 1}`, rule })),
    intent: lines(form["intent"]).map((goal, index) => ({ id: `intent-${index + 1}`, goal })),
  };
  return validateConfig(raw);
}

export const toYaml = (config: RedteamConfig): string => `${HEADER}${stringify(config, { lineWidth: 100 })}`;
