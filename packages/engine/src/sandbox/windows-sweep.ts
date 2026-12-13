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

/** The paths a journal lists. A journal that cannot be read or parsed lists none: its grants were never made. */
export function readJournal(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch { return []; }
}

export interface SweepItem { journal: string; paths: string[] }

/**
 * PowerShell arguments that finish the cleanup a killed launcher left: end any process still running in the run's
 * AppContainer, remove the profile's SID from each journaled path, delete the profile, then the journal. A journal stays
 * when any step fails, so the next sweep retries it. Ending the processes is needed because the Job Object's
 * kill-on-close does not reliably end the child when the launcher is killed (seen on GitHub's Windows runners, where the
 * launcher itself runs inside other jobs).
 */
export function windowsSweepArgs(items: readonly SweepItem[]): string[] {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$items = (ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[0])))).items",
    "Add-Type -TypeDefinition @'",
    ...WINDOWS_PROFILE_CS,
    "'@",
    ...WINDOWS_ACL_SCRIPT,
    "$lock = Enter-AclLock",
    "try {",
    "  foreach ($item in $items) {",
    "    $journal = $item.journal",
    "    $name = [System.IO.Path]::GetFileNameWithoutExtension($journal)",
    "    $clean = $true",
    "    try {",
    "      $alive = [ZeroProfile]::EndProcesses($name)",
    "      if ($alive -gt 0) { $clean = $false; [Console]::Error.WriteLine('0 windows sandbox: could not end ' + $alive + ' process(es) still running in ' + $name) }",
    "      $sid = New-Object System.Security.Principal.SecurityIdentifier([ZeroProfile]::SidOf($name))",
    "      foreach ($p in $item.paths) {",
    "        if (-not $p -or -not (Test-Path -LiteralPath $p)) { continue }",
    "        try { Remove-SidGrant $p $sid } catch { $clean = $false; [Console]::Error.WriteLine('0 windows sandbox: could not remove the grant on ' + $p + ': ' + $_.Exception.Message) }",
    "      }",
    "      [void][ZeroProfile]::DeleteAppContainerProfile($name)",
    "    } catch { $clean = $false; [Console]::Error.WriteLine('0 windows sandbox: ' + $_.Exception.Message) }",
    "    if ($clean) { Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue }",
    "  }",
    "} finally { Exit-AclLock $lock }",
  ].join("\n");
  // Windows PowerShell 5.1 does not unroll a top-level JSON array the way PowerShell 7 does, so the items travel as a property.
  const journalsB64 = Buffer.from(JSON.stringify({ items }), "utf8").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& {\n${ps}\n}`, journalsB64];
}

/**
 * Finish the cleanup of every launcher that was killed before it could clean up (timeout, abort, a crashed host).
 * Safe to repeat and to run beside live launchers: it only touches journals nobody holds. Best effort. A failure
 * leaves the journal for the next sweep. The result says how many journals it handed to PowerShell and what PowerShell
 * wrote to stderr, so a caller can report a sweep that did not finish.
 */
export function sweepStaleAppContainers(options: { journalDir: string; powershell: string; isReleased?: (file: string) => boolean; run?: typeof spawnSync }): { handed: number; exitCode: number | null; stderr: string } {
  const stale = staleJournals(options.journalDir, options.isReleased);
  if (stale.length === 0) return { handed: 0, exitCode: 0, stderr: "" };
  const run = options.run ?? spawnSync;
  const res = run(options.powershell, windowsSweepArgs(stale.map(journal => ({ journal, paths: readJournal(journal) }))), { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "ignore", "pipe"] });
  return { handed: stale.length, exitCode: res.status, stderr: String(res.stderr ?? "") + (res.error ? `${res.error.message}\n` : "") };
}
