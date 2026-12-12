/**
 * Team ownership of red-team configs, their targets and their runs (server team mode, see enterprise/src/rbac/teams.ts).
 * A config names its owner with `team:`; a run keeps the team its config had when it was made. A signed-in account limited to
 * some teams sees only what those teams own, plus untagged configs and runs (shared with the whole workspace). Without teams,
 * or for an account with no team limit, nothing changes.
 */
import { lstatSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { parse as parseYaml } from "yaml";
import { TEAM_NAME } from "@0/engine";
import { teamAllows } from "../enterprise-bridge.js";
import { WebRequestError } from "./dashboard-http.js";

/** The teams an account is limited to, or null for no limit. */
export type MemberTeams = readonly string[] | null;

const MAX_CONFIG_BYTES = 1024 * 1024;

/** The team limit of the request's account: what the context reports, else none. */
export function memberTeamsOf(context: { teams?: (req: IncomingMessage) => MemberTeams | undefined }, req: IncomingMessage): MemberTeams {
  return context.teams?.(req) ?? null;
}

/**
 * The `team:` of a config file. `{ team: undefined }` when the file is missing or names no team (shared). `{ unreadable: true }`
 * when the owner cannot be read (too large, a link, not YAML), so a team-limited account is refused rather than guessing.
 */
export function configTeam(path: string): { team: string | undefined } | { unreadable: true } {
  let stat;
  try { stat = lstatSync(path); } catch { return { team: undefined }; }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return { unreadable: true };
  let raw: unknown;
  try { raw = parseYaml(readFileSync(path, "utf8"), { maxAliasCount: 20 }); } catch { return { unreadable: true }; }
  if (raw === null || raw === undefined) return { team: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) return { unreadable: true };
  const team = (raw as Record<string, unknown>)["team"];
  if (team === undefined) return { team: undefined };
  return typeof team === "string" && TEAM_NAME.test(team) ? { team } : { unreadable: true };
}

/** True when the account may see the config (and its targets and runs as a whole). */
export function configVisible(path: string, teams: MemberTeams): boolean {
  if (teams === null) return true;
  const owner = configTeam(path);
  return "team" in owner && teamAllows(owner.team, teams);
}

/** True when the account may see something tagged with `team` (undefined: shared). */
export function teamVisible(team: string | undefined, teams: MemberTeams): boolean {
  return teamAllows(team, teams);
}

/** The console's `?team=` filter: a team name, or null for no filter. A malformed value is refused. */
export function teamFilter(url: URL): string | null {
  const value = url.searchParams.get("team");
  if (value === null || value === "") return null;
  if (!TEAM_NAME.test(value)) throw new WebRequestError("team must be a team name.", 400);
  return value;
}

/** Refuse a write that would give a config to a team the account is not in, or take one from such a team. */
export function assertMayOwn(team: string | undefined, teams: MemberTeams): void {
  if (teams === null || team === undefined) return;
  if (!teams.includes(team)) throw new WebRequestError("You can only give a config to a team you are in.", 403);
}
