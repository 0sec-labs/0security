import type { ResolvedSandbox } from "./policy.js";

/**
 * Build PowerShell arguments that launch `argv` inside a Win32 Job Object
 * (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, optional `ActiveProcessLimit = 1`
 * when child processes are disallowed, and optional `ProcessMemoryLimit`).
 *
 * Note: Win32 Job Objects enforce process-tree, child-count, and memory
 * limits; they do not enforce OS-level network filtering or arbitrary-path
 * filesystem ACLs for non-Node processes.
 */
export function windowsSandboxArgs(
  policy: ResolvedSandbox,
  argv: readonly string[],
  _options: { cwd?: string } = {},
): string[] {
  const restrictChildren = !policy.process && policy.programs.length === 0;
  const memoryBytes = policy.limits.memoryMb ? policy.limits.memoryMb * 1024 * 1024 : 0;
  const encodedArgs = JSON.stringify(argv);

  const ps = [
    "$ErrorActionPreference = 'Stop'",
    `$env:TEMP = ${JSON.stringify(policy.scratchDir)}`,
    `$env:TMP = ${JSON.stringify(policy.scratchDir)}`,
    "$code = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class ZeroJob {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit;",
    "    public long PerJobUserTimeLimit;",
    "    public uint LimitFlags;",
    "    public UIntPtr MinimumWorkingSetSize;",
    "    public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit;",
    "    public UIntPtr Affinity;",
    "    public uint PriorityClass;",
    "    public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit;",
    "    public UIntPtr JobMemoryLimit;",
    "    public UIntPtr PeakProcessMemoryUsed;",
    "    public UIntPtr PeakJobMemoryUsed;",
    "  }",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "}",
    "'@",
    "Add-Type -TypeDefinition $code",
    "$job = [ZeroJob]::CreateJobObjectW([IntPtr]::Zero, $null)",
    "$info = New-Object ZeroJob+JOBOBJECT_EXTENDED_LIMIT_INFORMATION",
    "$flags = 0x2000", // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    ...(restrictChildren ? ["$flags = $flags -bor 0x8", "$info.BasicLimitInformation.ActiveProcessLimit = 1"] : []),
    ...(memoryBytes > 0 ? ["$flags = $flags -bor 0x100", `$info.ProcessMemoryLimit = [UIntPtr]::new(${memoryBytes})`] : []),
    "$info.BasicLimitInformation.LimitFlags = $flags",
    "[void][ZeroJob]::SetInformationJobObject($job, 9, [ref]$info, [System.Runtime.InteropServices.Marshal]::SizeOf($info))",
    `$argv = ConvertFrom-Json -InputObject ${JSON.stringify(encodedArgs)}`,
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = $argv[0]",
    "$psi.UseShellExecute = $false",
    "for ($i = 1; $i -lt $argv.Count; $i++) { [void]$psi.ArgumentList.Add($argv[$i]) }",
    "$p = [System.Diagnostics.Process]::Start($psi)",
    "[void][ZeroJob]::AssignProcessToJobObject($job, $p.Handle)",
    "$p.WaitForExit()",
    "exit $p.ExitCode",
  ].join("; ");

  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps];
}
