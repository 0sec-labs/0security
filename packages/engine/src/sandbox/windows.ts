import path from "node:path";
import type { ResolvedSandbox } from "./policy.js";

/** One ACL grant the launcher adds for the run's AppContainer SID and removes when the run ends. */
export interface AppContainerGrant {
  path: string;
  access: "read" | "write";
  /** A failed required grant stops the run. Program folders are optional: a system install is usually readable already. */
  required: boolean;
}

const win = path.win32;
const drivePath = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);
const winUnder = (child: string, parent: string): boolean => {
  const c = win.resolve(child).toLowerCase();
  const q = win.resolve(parent).toLowerCase().replace(/\\+$/, "");
  return c === q || c.startsWith(`${q}\\`);
};

/**
 * What the AppContainer may touch. Everything else is denied by Windows itself: an AppContainer token passes an
 * access check only where the ACL names its SID or ALL APPLICATION PACKAGES (the Windows and Program Files folders).
 * Reads cover the extension folder and declared read paths; writes cover the scratch folder and declared write paths.
 * Each allowed program's folder is readable (an interpreter loads libraries next to it), except a folder that is a
 * drive root or holds the home folder, where only the program file is granted.
 */
export function appContainerGrants(policy: ResolvedSandbox, systemRoot: string = process.env.SystemRoot ?? "C:\\Windows"): AppContainerGrant[] {
  const grants: AppContainerGrant[] = [
    { path: policy.extensionDir, access: "read", required: true },
    ...policy.readPaths.map(p => ({ path: p, access: "read" as const, required: true })),
    { path: policy.scratchDir, access: "write", required: true },
    ...policy.writePaths.map(p => ({ path: p, access: "write" as const, required: true })),
  ];
  for (const exe of policy.execAllow) {
    if (!drivePath(exe) || winUnder(exe, systemRoot)) continue;
    const dir = win.dirname(exe);
    const broad = win.parse(dir).root.toLowerCase() === win.resolve(dir).toLowerCase() || (policy.home !== undefined && winUnder(policy.home, dir));
    grants.push({ path: broad ? exe : dir, access: "read", required: false });
  }
  const seen = new Set<string>();
  return grants.filter(g => { const k = `${g.access}:${win.resolve(g.path).toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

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
 * Build PowerShell arguments that launch `argv` in a fresh AppContainer inside a Win32 Job Object.
 *
 * - `argv`, the scratch folder, the cwd and the ACL grants are passed base64-encoded in `$args[0..3]`
 *   (never spliced into PowerShell source).
 * - Each run creates its own AppContainer profile (random name), grants its SID access to exactly the
 *   paths from `appContainerGrants`, and removes the grants and the profile when the child exits. A grant
 *   left behind by a killed launcher names a SID that no later run can get.
 * - Network: the child gets no capability SIDs unless the policy allows the network, and then only
 *   `internetClient` and `privateNetworkClientServer`. Loopback stays blocked for AppContainers either way.
 * - The child is created suspended, assigned to the Job Object before resuming, and every Win32 call
 *   fails closed. The job enforces kill-on-close, `ActiveProcessLimit = 1` when child processes are
 *   disallowed, a per-process CPU time limit and `ProcessMemoryLimit` when set.
 */
export function windowsSandboxArgs(
  policy: ResolvedSandbox,
  argv: readonly string[],
  options: { cwd?: string; systemRoot?: string } = {},
): string[] {
  const restrictChildren = !policy.process && policy.programs.length === 0;
  const memoryBytes = policy.limits.memoryMb ? policy.limits.memoryMb * 1024 * 1024 : 0;
  const argvB64 = Buffer.from(JSON.stringify(argv), "utf8").toString("base64");
  const scratchB64 = Buffer.from(policy.scratchDir, "utf8").toString("base64");
  const cwdB64 = Buffer.from(options.cwd ?? "", "utf8").toString("base64");
  const grantsB64 = Buffer.from(JSON.stringify(appContainerGrants(policy, options.systemRoot)), "utf8").toString("base64");
  const cpuTicks = policy.limits.cpuSeconds ? policy.limits.cpuSeconds * 10_000_000 : 0;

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
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct STARTUPINFOEXW { public STARTUPINFOW StartupInfo; public IntPtr lpAttributeList; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }",
    "  [DllImport(\"kernel32.dll\", EntryPoint = \"CreateProcessW\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern bool CreateProcessExW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEXW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);",
    "  [DllImport(\"kernel32.dll\")]",
    "  public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);",
    "  [DllImport(\"kernel32.dll\")]",
    "  public static extern IntPtr LocalFree(IntPtr hMem);",
    "  [DllImport(\"userenv.dll\", CharSet = CharSet.Unicode)]",
    "  public static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr capabilities, uint capabilityCount, out IntPtr sid);",
    "  [DllImport(\"userenv.dll\", CharSet = CharSet.Unicode)]",
    "  public static extern int DeleteAppContainerProfile(string name);",
    "  [DllImport(\"advapi32.dll\")]",
    "  public static extern IntPtr FreeSid(IntPtr sid);",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr stringSid);",
    "  [DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern bool ConvertStringSidToSidW(string stringSid, out IntPtr sid);",
    "  public static IntPtr CreateContainer(string name, out string sidText) {",
    "    sidText = null;",
    "    IntPtr sid;",
    "    int hr = CreateAppContainerProfile(name, name, \"0security extension sandbox\", IntPtr.Zero, 0, out sid);",
    "    if (hr != 0) { throw new Exception(\"CreateAppContainerProfile failed: 0x\" + hr.ToString(\"X8\")); }",
    "    IntPtr text;",
    "    if (!ConvertSidToStringSidW(sid, out text)) { DeleteAppContainerProfile(name); FreeSid(sid); throw new Exception(\"ConvertSidToStringSid failed: \" + Marshal.GetLastWin32Error()); }",
    "    sidText = Marshal.PtrToStringUni(text);",
    "    LocalFree(text);",
    "    return sid;",
    "  }",
    "  public static int StartInContainer(StringBuilder cmd, string cwd, IntPtr containerSid, bool network, ref STARTUPINFOW si, out PROCESS_INFORMATION pi) {",
    "    pi = new PROCESS_INFORMATION();",
    "    string[] capNames = network ? new string[] { \"S-1-15-3-1\", \"S-1-15-3-3\" } : new string[0];",
    "    IntPtr[] capSids = new IntPtr[capNames.Length];",
    "    int saSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));",
    "    IntPtr caps = IntPtr.Zero; IntPtr sc = IntPtr.Zero; IntPtr list = IntPtr.Zero; bool listReady = false;",
    "    try {",
    "      if (capNames.Length > 0) {",
    "        caps = Marshal.AllocHGlobal(saSize * capNames.Length);",
    "        for (int i = 0; i < capNames.Length; i++) {",
    "          if (!ConvertStringSidToSidW(capNames[i], out capSids[i])) { return Marshal.GetLastWin32Error(); }",
    "          SID_AND_ATTRIBUTES sa = new SID_AND_ATTRIBUTES(); sa.Sid = capSids[i]; sa.Attributes = 4;",
    "          Marshal.StructureToPtr(sa, IntPtr.Add(caps, i * saSize), false);",
    "        }",
    "      }",
    "      SECURITY_CAPABILITIES secCaps = new SECURITY_CAPABILITIES();",
    "      secCaps.AppContainerSid = containerSid; secCaps.Capabilities = caps; secCaps.CapabilityCount = (uint)capNames.Length;",
    "      sc = Marshal.AllocHGlobal(Marshal.SizeOf(secCaps));",
    "      Marshal.StructureToPtr(secCaps, sc, false);",
    "      IntPtr size = IntPtr.Zero;",
    "      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);",
    "      list = Marshal.AllocHGlobal(size);",
    "      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) { return Marshal.GetLastWin32Error(); }",
    "      listReady = true;",
    "      if (!UpdateProcThreadAttribute(list, 0, (IntPtr)0x20009, sc, (IntPtr)Marshal.SizeOf(secCaps), IntPtr.Zero, IntPtr.Zero)) { return Marshal.GetLastWin32Error(); }",
    "      STARTUPINFOEXW six = new STARTUPINFOEXW();",
    "      six.StartupInfo = si;",
    "      six.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEXW));",
    "      six.lpAttributeList = list;",
    "      if (!CreateProcessExW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x80000, IntPtr.Zero, string.IsNullOrEmpty(cwd) ? null : cwd, ref six, out pi)) { return Marshal.GetLastWin32Error(); }",
    "      return 0;",
    "    } finally {",
    "      if (listReady) { DeleteProcThreadAttributeList(list); }",
    "      if (list != IntPtr.Zero) { Marshal.FreeHGlobal(list); }",
    "      if (sc != IntPtr.Zero) { Marshal.FreeHGlobal(sc); }",
    "      if (caps != IntPtr.Zero) { Marshal.FreeHGlobal(caps); }",
    "      foreach (IntPtr s in capSids) { if (s != IntPtr.Zero) { LocalFree(s); } }",
    "    }",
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
    "$grants = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($args[3])))",
    `$network = ${policy.network ? "$true" : "$false"}`,
    "$exitCode = [uint32]1",
    "$job = [IntPtr]::Zero",
    "$sid = [IntPtr]::Zero",
    "$sidObj = $null",
    "$name = '0security.sb.' + [guid]::NewGuid().ToString('N')",
    "$granted = New-Object System.Collections.ArrayList",
    "$pi = New-Object ZeroJob+PROCESS_INFORMATION",
    "try {",
    "  $job = [ZeroJob]::CreateJobObjectW([IntPtr]::Zero, $null)",
    "  if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject failed' }",
    "  $info = New-Object ZeroJob+JOBOBJECT_EXTENDED_LIMIT_INFORMATION",
    "  $flags = [uint32]0x2000",
    ...(restrictChildren ? ["  $flags = $flags -bor [uint32]0x8", "  $info.BasicLimitInformation.ActiveProcessLimit = 1"] : []),
    ...(cpuTicks > 0 ? ["  $flags = $flags -bor [uint32]0x2", `  $info.BasicLimitInformation.PerProcessUserTimeLimit = [long]${cpuTicks}`] : []),
    ...(memoryBytes > 0 ? ["  $flags = $flags -bor [uint32]0x100", `  $info.ProcessMemoryLimit = [UIntPtr]::new(${memoryBytes})`] : []),
    "  $info.BasicLimitInformation.LimitFlags = $flags",
    "  if (-not [ZeroJob]::SetInformationJobObject($job, 9, [ref]$info, [System.Runtime.InteropServices.Marshal]::SizeOf($info))) { throw 'SetInformationJobObject failed' }",
    "  $sidText = $null",
    "  $sid = [ZeroJob]::CreateContainer($name, [ref]$sidText)",
    "  $sidObj = New-Object System.Security.Principal.SecurityIdentifier($sidText)",
    "  foreach ($g in $grants) {",
    "    try {",
    "      $item = Get-Item -LiteralPath $g.path -Force",
    "      $rights = if ($g.access -eq 'write') { [System.Security.AccessControl.FileSystemRights]::Modify } else { [System.Security.AccessControl.FileSystemRights]::ReadAndExecute }",
    "      $acl = $item.GetAccessControl('Access')",
    "      if ($item.PSIsContainer) { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sidObj, $rights, ([System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'), ([System.Security.AccessControl.PropagationFlags]::None), ([System.Security.AccessControl.AccessControlType]::Allow)) }",
    "      else { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sidObj, $rights, ([System.Security.AccessControl.AccessControlType]::Allow)) }",
    "      $acl.AddAccessRule($rule)",
    "      [void]$granted.Add($item.FullName)",
    "      $item.SetAccessControl($acl)",
    "    } catch { if ($g.required) { throw ('cannot grant the sandbox access to ' + $g.path + ': ' + $_.Exception.Message) } }",
    "  }",
    "  $si = New-Object ZeroJob+STARTUPINFOW",
    "  $si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)",
    "  $si.dwFlags = 0x100",
    "  $si.hStdInput = [ZeroJob]::GetStdHandle(-10)",
    "  $si.hStdOutput = [ZeroJob]::GetStdHandle(-11)",
    "  $si.hStdError = [ZeroJob]::GetStdHandle(-12)",
    "  $sbCmd = New-Object System.Text.StringBuilder($cmdLine)",
    "  $err = [ZeroJob]::StartInContainer($sbCmd, $cwd, $sid, $network, [ref]$si, [ref]$pi)",
    "  if ($err -ne 0) { throw ('CreateProcess in the AppContainer failed: Win32 error ' + $err) }",
    "  if (-not [ZeroJob]::AssignProcessToJobObject($job, $pi.hProcess)) { throw 'AssignProcessToJobObject failed' }",
    "  if ([ZeroJob]::ResumeThread($pi.hThread) -eq [uint32]::MaxValue) { throw 'ResumeThread failed' }",
    "  [void][ZeroJob]::WaitForSingleObject($pi.hProcess, [uint32]::MaxValue)",
    "  [void][ZeroJob]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)",
    "} catch {",
    "  [Console]::Error.WriteLine('0 windows sandbox: ' + $_.Exception.Message)",
    "  if ($pi.hProcess -ne [IntPtr]::Zero) { [void][ZeroJob]::TerminateProcess($pi.hProcess, 1) }",
    "  $exitCode = [uint32]1",
    "} finally {",
    "  if ($pi.hThread -ne [IntPtr]::Zero) { [void][ZeroJob]::CloseHandle($pi.hThread) }",
    "  if ($pi.hProcess -ne [IntPtr]::Zero) { [void][ZeroJob]::CloseHandle($pi.hProcess) }",
    "  if ($job -ne [IntPtr]::Zero) { [void][ZeroJob]::CloseHandle($job) }",
    "  if ($sidObj) {",
    "    foreach ($p in $granted) {",
    "      try { $item = Get-Item -LiteralPath $p -Force; $acl = $item.GetAccessControl('Access'); $acl.PurgeAccessRules($sidObj); $item.SetAccessControl($acl) }",
    "      catch { [Console]::Error.WriteLine('0 windows sandbox: could not remove the grant on ' + $p + ': ' + $_.Exception.Message) }",
    "    }",
    "  }",
    "  if ($sid -ne [IntPtr]::Zero) { [void][ZeroJob]::DeleteAppContainerProfile($name); [void][ZeroJob]::FreeSid($sid) }",
    "}",
    "[Environment]::Exit([BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$exitCode), 0))",
  ].join("\n");

  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& {\n${ps}\n}`, argvB64, scratchB64, cwdB64, grantsB64];
  const length = args.reduce((n, a) => n + a.length + 1, 0);
  if (length > WINDOWS_MAX_COMMAND_LINE) {
    throw new Error(`the Windows sandbox command line would be ${length} characters, over the ${WINDOWS_MAX_COMMAND_LINE} limit (CreateProcess allows 32767); pass fewer or shorter arguments`);
  }
  return args;
}
