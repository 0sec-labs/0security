// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Teams own red-team configs, their targets and their runs. A team names its members by account id and by the
// identity-provider groups that belong to it. Pure functions: no I/O, no network, no license check (the call site checks).
import { groupsOf } from "./groups.js";

/** One team in the team configuration: `{ "members": ["alice"], "groups": ["sec-payments"] }`. */
export interface TeamDefinition {
  members?: string[];
  groups?: string[];
}

/** A team name: lowercase letters, digits, '-' and '_', starting with a letter. The same rule as `team:` in redteam.yaml. */
export const TEAM_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_TEAMS = 200;
const MAX_ENTRIES = 1000;

function stringList(value: unknown, where: string, max: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ENTRIES || !value.every((item) => typeof item === "string" && item.length >= 1 && item.length <= max)) {
    throw new Error(`${where} must be a list of names (at most ${MAX_ENTRIES}, each 1-${max} characters)`);
  }
  return [...new Set(value as string[])];
}

/** Check the `teams` value of the team configuration. Throws a plain message on bad input. Undefined stays undefined (teams off). */
export function parseTeams(value: unknown): Record<string, TeamDefinition> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("teams must be an object of team name to { members, groups }");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_TEAMS) throw new Error(`teams: at most ${MAX_TEAMS} teams`);
  const out: Record<string, TeamDefinition> = Object.create(null) as Record<string, TeamDefinition>;
  for (const [name, raw] of entries) {
    if (!TEAM_NAME.test(name)) throw new Error(`teams: "${name.slice(0, 64)}" is not a valid team name (lowercase letters, digits, - and _)`);
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`teams.${name}: must be an object`);
    const def = raw as Record<string, unknown>;
    for (const key of Object.keys(def)) if (key !== "members" && key !== "groups") throw new Error(`teams.${name}: unknown field "${key.slice(0, 40)}"`);
    const members = stringList(def.members, `teams.${name}.members`, 160);
    const groups = stringList(def.groups, `teams.${name}.groups`, 256);
    out[name] = { ...(members ? { members } : {}), ...(groups ? { groups } : {}) };
  }
  return out;
}

/**
 * The teams an account belongs to: every team that lists its id as a member or lists one of its identity-provider groups.
 * `groups` is what the provider reported (the OIDC groups claim, the SAML group attribute, SCIM group names). Sorted, no repeats.
 */
export function teamsOf(userId: string, groups: unknown, teams: Readonly<Record<string, TeamDefinition>>): string[] {
  const present = groupsOf(groups);
  const out: string[] = [];
  for (const [name, def] of Object.entries(teams)) {
    if (def.members?.includes(userId) || def.groups?.some((group) => present.has(group))) out.push(name);
  }
  return out.sort();
}
