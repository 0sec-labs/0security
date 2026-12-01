import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamUserTable } from "@0/engine/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyTestLicense } from "../../web/__fixtures__/test-license.js";
import { defaultTeamConfigPath, isolatedTeamPaths } from "../../web/team-setup.js";
import { runLicenseStatus } from "../license-status.js";

let root: string; let work: string; let restore: (() => void) | undefined;
const saved = { ZERO_LICENSE: process.env.ZERO_LICENSE, ZERO_LICENSE_FILE: process.env.ZERO_LICENSE_FILE, ZERO_TEAM_CONFIG: process.env.ZERO_TEAM_CONFIG };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "0-license-status-")); work = join(root, "work"); mkdirSync(work);
  delete process.env.ZERO_LICENSE; delete process.env.ZERO_LICENSE_FILE; delete process.env.ZERO_TEAM_CONFIG;
});
afterEach(() => {
  restore?.(); restore = undefined;
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(root, { recursive: true, force: true });
});

function teamWorkspace(count: number, withDatabase: boolean) {
  const users = Array.from({ length: count }, (_, i) => ({ id: `u${i}`, name: `U${i}`, role: i === 0 ? "owner" : "viewer" }));
  const path = defaultTeamConfigPath(work, root);
  mkdirSync(join(root, "team-configs"), { recursive: true });
  writeFileSync(path, JSON.stringify({ workspace: { id: "ws-1", name: "WS" }, users }), { mode: 0o600 }); chmodSync(path, 0o600);
  if (withDatabase) {
    const { stateDir, dbPath } = isolatedTeamPaths("ws-1", root); mkdirSync(stateDir, { recursive: true });
    const table = new TeamUserTable(dbPath);
    table.importMissing(users.map((u) => ({ id: u.id, name: u.name, role: u.role, passwordHash: null, oidcSub: null, source: "file" as const })));
    table.close();
  }
}
function run(json = false) {
  const lines: string[] = [];
  runLicenseStatus({ json }, { out: (line) => lines.push(line), cwd: work, stateRoot: root });
  return lines.join("\n");
}

describe("license status", () => {
  it("shows the free cap and the seats used", () => {
    teamWorkspace(3, true);
    const text = run();
    expect(text).toContain("License: none (free features only)");
    expect(text).toContain("Team seats: 3 of 5 used (free edition)");
  });

  it("shows the licensed seats from the key", () => {
    restore = applyTestLicense(["rbac"], { seats: 12 });
    teamWorkspace(4, true);
    const text = run();
    expect(text).toContain("Seats: 12");
    expect(text).toContain("Team seats: 4 of 12 used");
    expect(text).not.toContain("free edition)");
  });

  it("counts a workspace that has no database yet from its team file, and prints JSON", () => {
    teamWorkspace(2, false);
    const json = JSON.parse(run(true));
    expect(json.team).toEqual({ used: 2, allowed: 5, source: "free", counted: "team-file" });
    expect(json.state).toBe("none");
  });

  it("says so when there is no team workspace", () => {
    expect(run()).toContain("Team seats: 5 allowed (free edition); no team workspace found for this folder");
    expect(JSON.parse(run(true)).team).toMatchObject({ used: null, counted: "none" });
  });

  it("names no price", () => {
    teamWorkspace(1, true);
    expect(run()).not.toMatch(/[$€£]|\bCHF\b/);
  });
});
