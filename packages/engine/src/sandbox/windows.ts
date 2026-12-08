import type { ResolvedSandbox } from "./policy.js";

/**
 * The PowerShell `Quote-WinArg` routine, exactly as it is embedded in the launcher script
 * (CommandLineToArgvW-compatible quoting). Exported so tests exercise the real text.
 */
export const WINDOWS_QUOTER_SCRIPT: readonly string[] = [
  "function Quote-WinArg([string]$a) {",
  "  if ($a -eq '') { return '\"\"' }",
  "  if ($a -notmatch '[\\s\"]') { return $a }",
  "  $sb = New-Object System.Text.StringBuilder",
  "  [void]$sb.Append('\"')",
  "  $bs = 0",
  "  foreach ($ch in $a.ToCharArray()) {",
  "    if ($ch -eq '\\') { $bs++ }",
  "    elseif ($ch -eq '\"') { [void]$sb.Append('\\', $bs * 2 + 1); [void]$sb.Append('\"'); $bs = 0 }",
  "    else { if ($bs -gt 0) { [void]$sb.Append('\\', $bs); $bs = 0 }; [void]$sb.Append($ch) }",
  "  }",
  "  if ($bs -gt 0) { [void]$sb.Append('\\', $bs * 2) }",
  "  [void]$sb.Append('\"')",
  "  return $sb.ToString()",
  "}",
];

/** CreateProcess caps a command line at 32767 characters; stay well under it. */
export const WINDOWS_MAX_COMMAND_LINE = 30000;

/**
 * Build PowerShell arguments that launch `argv` inside a Win32 Job Object.
 *
 * - `argv` is passed as a base64-encoded JSON array in `$args[0]` (never spliced
 *   into PowerShell source).
 * - The child is created suspended (`CREATE_SUSPENDED`), assigned to the Job
 *   Object before resuming (no race), and every Win32 call fails closed.
 * - Enforces: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `ActiveProcessLimit = 1`
 *   when child processes are disallowed, and `ProcessMemoryLimit` when set.
 *   Does NOT enforce OS-level network filtering or non-Node filesystem ACLs.
 */
export function windowsSandboxArgs(
  policy: ResolvedSandbox,
  argv: readonly string[],
  options: { cwd?: string } = {},
): string[] {
  const restrictChildren = !policy.process && policy.programs.length === 0;
  const memoryBytes = policy.limits.memoryMb ? policy.limits.memoryMb * 1024 * 1024 : 0;
  const argvB64 = Buffer.from(JSON.stringify(argv), "utf8").toString("base64");
  const scratchB64 = Buffer.from(policy.scratchDir, "utf8").toString("base64");
  const cwdB64 = Buffer.from(options.cwd ?? "", "utf8").toString("base64");

  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$raw = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[0]))",
    "$argv = ConvertFrom-Json -InputObject $raw",
    "if (-not $argv -or $argv.Count -lt 1) { exit 1 }",
    "$scratch = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[1]))",
    "$env:TEMP = $scratch",
    "$env:TMP = $scratch",
    "$cwd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[2]))",
    "if ($cwd -eq '') { $cwd = $null }",
    "$code = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class ZeroJob {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct STARTUPINFOW {",
    "    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;",
    "    public int dwX; public int dwY; public int dwXSize; public int dwYSize;",
    "    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;",
    "    public int dwFlags; public short wShowWindow; public short cbReserved2;",
    "    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct PROCESS_INFORMATION {",
    "    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;",
    "    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;",
    "    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;",
    "  }",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);",
    "  public static bool StartSuspended(StringBuilder cmd, string cwd, ref STARTUPINFOW si, out PROCESS_INFORMATION pi) {",
    "    return CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4, IntPtr.Zero, string.IsNullOrEmpty(cwd) ? null : cwd, ref si, out pi);",
    "  }",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern uint ResumeThread(IntPtr hThread);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool CloseHandle(IntPtr hObject);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern IntPtr GetStdHandle(int nStdHandle);",
    "}",
    "'@",
    "Add-Type -TypeDefinition $code",
    ...WINDOWS_QUOTER_SCRIPT,
    "$cmdLine = ($argv | ForEach-Object { Quote-WinArg $_ }) -join ' '",
    "$job = [ZeroJob]::CreateJobObjectW([IntPtr]::Zero, $null)",
    "if ($job -eq [IntPtr]::Zero) { exit 1 }",
    "$info = New-Object ZeroJob+JOBOBJECT_EXTENDED_LIMIT_INFORMATION",
    "$flags = [uint32]0x2000",
    ...(restrictChildren ? ["$flags = $flags -bor [uint32]0x8", "$info.BasicLimitInformation.ActiveProcessLimit = 1"] : []),
    ...(memoryBytes > 0 ? ["$flags = $flags -bor [uint32]0x100", `$info.ProcessMemoryLimit = [UIntPtr]::new(${memoryBytes})`] : []),
    "$info.BasicLimitInformation.LimitFlags = $flags",
    "$ok = [ZeroJob]::SetInformationJobObject($job, 9, [ref]$info, [System.Runtime.InteropServices.Marshal]::SizeOf($info))",
    "if (-not $ok) { [void][ZeroJob]::CloseHandle($job); exit 1 }",
    "$si = New-Object ZeroJob+STARTUPINFOW",
    "$si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)",
    "$si.dwFlags = 0x100",
    "$si.hStdInput = [ZeroJob]::GetStdHandle(-10)",
    "$si.hStdOutput = [ZeroJob]::GetStdHandle(-11)",
    "$si.hStdError = [ZeroJob]::GetStdHandle(-12)",
    "$pi = New-Object ZeroJob+PROCESS_INFORMATION",
    "$sbCmd = New-Object System.Text.StringBuilder($cmdLine)",
    "$started = [ZeroJob]::StartSuspended($sbCmd, $cwd, [ref]$si, [ref]$pi)",
    "if (-not $started) { [void][ZeroJob]::CloseHandle($job); exit 1 }",
    "$assigned = [ZeroJob]::AssignProcessToJobObject($job, $pi.hProcess)",
    "if (-not $assigned) { [void][ZeroJob]::TerminateProcess($pi.hProcess, 1); [void][ZeroJob]::CloseHandle($pi.hThread); [void][ZeroJob]::CloseHandle($pi.hProcess); [void][ZeroJob]::CloseHandle($job); exit 1 }",
    "$resumed = [ZeroJob]::ResumeThread($pi.hThread)",
    "if ($resumed -eq [uint32]::MaxValue) { [void][ZeroJob]::TerminateProcess($pi.hProcess, 1); [void][ZeroJob]::CloseHandle($pi.hThread); [void][ZeroJob]::CloseHandle($pi.hProcess); [void][ZeroJob]::CloseHandle($job); exit 1 }",
    "[void][ZeroJob]::WaitForSingleObject($pi.hProcess, [uint32]::MaxValue)",
    "$exitCode = [uint32]1",
    "[void][ZeroJob]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)",
    "[void][ZeroJob]::CloseHandle($pi.hThread)",
    "[void][ZeroJob]::CloseHandle($pi.hProcess)",
    "[void][ZeroJob]::CloseHandle($job)",
    "[Environment]::Exit([BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$exitCode), 0))",
  ].join("\n");

  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& {\n${ps}\n}`, argvB64, scratchB64, cwdB64];
  const length = args.reduce((n, a) => n + a.length + 1, 0);
  if (length > WINDOWS_MAX_COMMAND_LINE) {
    throw new Error(`the Windows sandbox command line would be ${length} characters, over the ${WINDOWS_MAX_COMMAND_LINE} limit (CreateProcess allows 32767); pass fewer or shorter arguments`);
  }
  return args;
}
