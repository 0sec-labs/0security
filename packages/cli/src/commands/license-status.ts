// `0security license status` — the enterprise license in this process's environment and how many team seats it covers.
// Offline: the key is verified on this machine and nothing is sent anywhere.
import { existsSync } from "node:fs";
import type { Command } from "commander";
import { TeamUserTable } from "@0/engine/storage";
import { licenseStatusLines, readLicenseStatus, teamSeatLimit } from "../enterprise-bridge.js";
import { findTeamConfigPath, isolatedTeamPaths, readPrivateConfig } from "../web/team-setup.js";

export interface LicenseCommandDeps { out?: (line: string) => void; cwd?: string; stateRoot?: string }

export interface TeamSeatReport {
  /** Accounts that hold a seat; null when no team workspace was found. */
  used: number | null;
  allowed: number;
  source: "free" | "license";
  /** Where `used` was counted: the server database, the team file, or nowhere. */
  counted: "database" | "team-file" | "none";
}

/** Count the accounts of this folder's team workspace. A disabled or deleted account holds no seat. */
export function readTeamSeats(options: { cwd?: string; stateRoot?: string; configPath?: string } = {}): TeamSeatReport {
  const seats = teamSeatLimit();
  const base = { allowed: seats.allowed, source: seats.source };
  try {
    const path = findTeamConfigPath({ workspacePath: options.cwd ?? process.cwd(), stateRoot: options.stateRoot, explicitConfigPath: options.configPath ?? process.env.ZERO_TEAM_CONFIG });
    if (!path || !existsSync(path)) return { ...base, used: null, counted: "none" };
    const config = readPrivateConfig(path);
    const { dbPath } = isolatedTeamPaths(config.workspace.id, options.stateRoot);
    if (existsSync(dbPath)) {
      const table = new TeamUserTable(dbPath);
      try { return { ...base, used: table.list().filter((row) => row.active && !row.deleted).length, counted: "database" }; } finally { table.close(); }
    }
    return { ...base, used: config.users.length, counted: "team-file" };
  } catch {
    return { ...base, used: null, counted: "none" };
  }
}

/** The `Team seats:` line shared by `license status` and `config get license`. */
export function seatLine(team: TeamSeatReport): string {
  const edition = team.source === "free" ? " (free edition)" : "";
  return team.used === null ? `Team seats: ${team.allowed} allowed${edition}; no team workspace found for this folder` : `Team seats: ${team.used} of ${team.allowed} used${edition}`;
}

export function runLicenseStatus(options: { json?: boolean; config?: string } = {}, deps: LicenseCommandDeps = {}): void {
  const out = deps.out ?? ((line: string) => console.log(line));
  const status = readLicenseStatus();
  const team = readTeamSeats({ cwd: deps.cwd, stateRoot: deps.stateRoot, configPath: options.config });
  if (options.json) out(JSON.stringify({ ...status, team }));
  else {
    const lines = licenseStatusLines(status);
    lines.push(seatLine(team));
    out(lines.join("\n"));
  }
  process.exitCode = 0;
}

export function registerLicenseStatusCommand(license: Command, deps: LicenseCommandDeps = {}): void {
  license
    .command("status")
    .description("Show the license state, its expiry and how many team seats are used and allowed")
    .option("--config <path>", "Team configuration to count seats from (default: ZERO_TEAM_CONFIG or this folder's team workspace)")
    .option("--json", "Print JSON")
    .action((opts: { json?: boolean; config?: string }) => runLicenseStatus(opts, deps));
}
