import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WINDOWS_ACL_SCRIPT, WINDOWS_PROFILE_CS } from "./windows.js";

/** A launcher names its journal after its AppContainer profile. Nothing else in the folder is ours to touch. */
const JOURNAL_FILE = /^0security\.sb\.[0-9a-f]{32}\.json$/;

/** A running launcher holds its journal open with sharing denied, so only a journal whose launcher is gone can be opened. */
const released = (file: string): boolean => {
  try { fs.closeSync(fs.openSync(file, "r")); return true; } catch { return false; }
};

/** The journals of launchers that are no longer running. */
export function staleJournals(journalDir: string, isReleased: (file: string) => boolean = released): string[] {
  let names: string[];
  try { names = fs.readdirSync(journalDir); } catch { return []; }
  return names.filter(n => JOURNAL_FILE.test(n)).map(n => path.join(journalDir, n)).filter(isReleased);
}

/**
 * PowerShell arguments that finish the cleanup a killed launcher left: remove the profile's SID from each journaled
 * path, delete the profile, then the journal. A journal stays when any step fails, so the next sweep retries it.
 */
export function windowsSweepArgs(journals: readonly string[]): string[] {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$journals = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[0])))",
    "Add-Type -TypeDefinition @'",
    ...WINDOWS_PROFILE_CS,
    "'@",
    ...WINDOWS_ACL_SCRIPT,
    "$lock = Enter-AclLock",
    "try {",
    "  foreach ($journal in $journals) {",
    "    $name = [System.IO.Path]::GetFileNameWithoutExtension($journal)",
    "    $clean = $true",
    "    try {",
    "      $paths = @()",
    "      try { $paths = @(ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($journal))) } catch { $paths = @() }",
    "      $sid = New-Object System.Security.Principal.SecurityIdentifier([ZeroProfile]::SidOf($name))",
    "      foreach ($p in $paths) {",
    "        if (-not (Test-Path -LiteralPath $p)) { continue }",
    "        try { Remove-SidGrant $p $sid } catch { $clean = $false; [Console]::Error.WriteLine('0 windows sandbox: could not remove the grant on ' + $p + ': ' + $_.Exception.Message) }",
    "      }",
    "      [void][ZeroProfile]::DeleteAppContainerProfile($name)",
    "    } catch { $clean = $false; [Console]::Error.WriteLine('0 windows sandbox: ' + $_.Exception.Message) }",
    "    if ($clean) { Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue }",
    "  }",
    "} finally { Exit-AclLock $lock }",
  ].join("\n");
  const journalsB64 = Buffer.from(JSON.stringify(journals), "utf8").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& {\n${ps}\n}`, journalsB64];
}

/**
 * Finish the cleanup of every launcher that was killed before it could clean up (timeout, abort, a crashed host).
 * Safe to repeat and to run beside live launchers: it only touches journals nobody holds. Best effort. A failure
 * leaves the journal for the next sweep. Returns how many journals it handed to PowerShell.
 */
export function sweepStaleAppContainers(options: { journalDir: string; powershell: string; isReleased?: (file: string) => boolean; run?: typeof spawnSync }): number {
  const stale = staleJournals(options.journalDir, options.isReleased);
  if (stale.length === 0) return 0;
  const run = options.run ?? spawnSync;
  run(options.powershell, windowsSweepArgs(stale), { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "ignore", "ignore"] });
  return stale.length;
}
