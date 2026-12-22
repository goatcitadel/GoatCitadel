import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CodeModeSandboxConfig } from "../../config.js";
import {
  assertCodeModeSyntheticLaunchEnv,
  assertLaunchable,
  buildCommonProbeChecks,
  buildSandboxMetadata,
  rejectUnsafeProfilePath,
  type CodeModeHostSandboxAdapter,
  type CodeModeSandboxAdapterDependencies,
  type CodeModeSandboxLaunchInput,
  type CodeModeSandboxLaunchSpec,
} from "./types.js";

export class WindowsAppContainerSandboxAdapter implements CodeModeHostSandboxAdapter {
  public readonly adapterId = "windows-appcontainer";
  public readonly platform = "win32" as const;

  public constructor(private readonly dependencies: CodeModeSandboxAdapterDependencies) {}

  public probe(config: CodeModeSandboxConfig) {
    const checks = buildCommonProbeChecks(config);
    checks.checksPassed.push("win32_adapter_present");

    const powershellPath = this.resolvePowerShell();
    if (powershellPath) {
      checks.checksPassed.push("win32_powershell_present");
    } else {
      checks.checksFailed.push("win32_powershell_missing");
    }

    if (isAppContainerCapable(this.dependencies.osRelease)) {
      checks.checksPassed.push(
        "win32_appcontainer_prerequisites_available",
        "win32_stdio_jsonrpc_transport_intended",
        "network_isolation_intended",
        "temp_workspace_acl_intended",
        "privilege_reduction_intended",
        "windows_job_limits_intended",
      );
    } else {
      checks.checksFailed.push("win32_appcontainer_os_unsupported");
    }

    return buildSandboxMetadata({
      platform: this.platform,
      config,
      checksPassed: checks.checksPassed,
      checksFailed: checks.checksFailed,
    });
  }

  public async prepareLaunch(input: CodeModeSandboxLaunchInput): Promise<CodeModeSandboxLaunchSpec> {
    const powershellPath = this.resolvePowerShell();
    assertLaunchable(
      buildSandboxMetadata({
        platform: this.platform,
        config: {
          mode: "best_effort_host",
          required: true,
          bestEffortHostEnabled: Boolean(powershellPath) && isAppContainerCapable(this.dependencies.osRelease),
        },
        checksPassed:
          powershellPath && isAppContainerCapable(this.dependencies.osRelease)
            ? [
                "win32_powershell_present",
                "win32_appcontainer_prerequisites_available",
                "win32_stdio_jsonrpc_transport_intended",
                "network_isolation_intended",
                "temp_workspace_acl_intended",
                "privilege_reduction_intended",
                "windows_job_limits_intended",
              ]
            : [],
        checksFailed: [
          ...(powershellPath ? [] : ["win32_powershell_missing"]),
          ...(isAppContainerCapable(this.dependencies.osRelease) ? [] : ["win32_appcontainer_os_unsupported"]),
        ],
      }),
    );
    const launchPowerShellPath = powershellPath as string;
    assertCodeModeSyntheticLaunchEnv(input.env);

    rejectUnsafeProfilePath(input.runTempRoot);
    rejectUnsafeProfilePath(input.nodePath);
    rejectUnsafeProfilePath(input.harnessPath);
    await fs.mkdir(input.runTempRoot, { recursive: true });
    const stagedNodePath = path.join(input.runTempRoot, "code-mode-node.exe");
    const stagedHarnessPath = path.join(input.runTempRoot, "code-mode-harness.mjs");
    await fs.copyFile(input.nodePath, stagedNodePath);
    await fs.copyFile(input.harnessPath, stagedHarnessPath);
    const launcherPath = path.join(input.runTempRoot, "code-mode-appcontainer-launcher.ps1");
    await fs.writeFile(
      launcherPath,
      buildPowerShellLauncher({ ...input, nodePath: stagedNodePath, harnessPath: stagedHarnessPath }, [
        `--max-old-space-size=${input.heapMb}`,
        "--input-type=module",
        "--eval",
        buildHarnessEvalBootstrap(resolveSandboxRelativeArgument(input.runTempRoot, stagedHarnessPath)),
      ]),
      "utf8",
    );

    return {
      transport: "stdio_jsonrpc",
      executable: launchPowerShellPath,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", launcherPath],
      cwd: input.runTempRoot,
      env: {
        ...input.env,
        GOATCITADEL_CODE_MODE_TRANSPORT: "stdio_jsonrpc",
      },
      shell: false,
      enforcedWorkspaceRoot: input.runTempRoot,
      generatedArtifacts: [launcherPath, stagedNodePath, stagedHarnessPath],
      advisoryUnsandboxed: false,
    };
  }

  private resolvePowerShell(): string | undefined {
    return (
      this.dependencies.resolveCommand("powershell.exe", this.platform) ??
      this.dependencies.resolveCommand("pwsh.exe", this.platform)
    );
  }
}

function isAppContainerCapable(osRelease: string): boolean {
  const [majorText, minorText] = osRelease.split(".");
  const major = Number(majorText);
  const minor = Number(minorText ?? "0");
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  return major > 6 || (major === 6 && minor >= 2);
}

/** CreateAppContainerProfile rejects names longer than 64 characters with E_INVALIDARG. */
export const APPCONTAINER_PROFILE_NAME_MAX_LENGTH = 64;
const APPCONTAINER_PROFILE_PREFIX = "GoatCitadel.CodeMode.";

/**
 * A per-run AppContainer profile name within the Windows limit. Short run ids stay readable; longer ones (every
 * `code-run-<uuid>` id is 45 characters, 66 with the prefix) use a SHA-256 prefix of the run id, so each run still
 * gets its own profile.
 */
export function buildAppContainerProfileName(runId: string): string {
  const readable = `${APPCONTAINER_PROFILE_PREFIX}${runId.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
  if (readable.length <= APPCONTAINER_PROFILE_NAME_MAX_LENGTH) {
    return readable;
  }
  const digest = createHash("sha256").update(runId, "utf8").digest("hex");
  return `${APPCONTAINER_PROFILE_PREFIX}${digest.slice(0, APPCONTAINER_PROFILE_NAME_MAX_LENGTH - APPCONTAINER_PROFILE_PREFIX.length)}`;
}

// Forced termination can skip the launcher's finally block. Only accept a parent-generated
// proof ID, never a name provided by a report, the launched process or a normal Code Mode run.
export async function removeTimedOutCanaryProfile(powerShell: string, runId: string): Promise<void> {
  if (!/^canary-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(runId)) {
    throw new Error("Expected a unique canary run ID.");
  }
  const cleanup = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -Namespace GoatCitadel -Name CanaryCleanup -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("userenv.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int DeleteAppContainerProfile(string name);
'@
if ([GoatCitadel.CanaryCleanup]::DeleteAppContainerProfile($env:GOATCITADEL_CANARY_PROFILE) -ne 0) { exit 1 }
`;
  await new Promise<void>((resolve, reject) => {
    execFile(
      powerShell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cleanup],
      {
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 64 * 1024,
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          GOATCITADEL_CANARY_PROFILE: buildAppContainerProfileName(runId),
        },
      },
      (error) => (error ? reject(new Error("AppContainer profile cleanup failed.")) : resolve()),
    );
  });
}

function buildPowerShellLauncher(input: CodeModeSandboxLaunchInput, nodeArguments: string[]): string {
  rejectUnsafeProfilePath(input.runTempRoot);
  rejectUnsafeProfilePath(input.nodePath);
  rejectUnsafeProfilePath(input.harnessPath);
  const profileName = buildAppContainerProfileName(input.runId);
  // Emit fixed diagnostic markers for the synthetic proof only. Regular Code Mode transport is unchanged.
  const canary = Boolean(input.env.GOATCITADEL_HOSTILE_CANARY_REPORT_PATH);
  const trace = (phase: string) => (canary ? `Console.Error.WriteLine("[canary:${phase}]");` : "");
  return String.raw`$ErrorActionPreference = 'Stop'
$profileName = ${quotePowerShell(profileName)}
$displayName = 'GoatCitadel Code Mode'
$workspace = ${quotePowerShell(input.runTempRoot)}
$nodePath = ${quotePowerShell(input.nodePath)}
$harnessPath = ${quotePowerShell(input.harnessPath)}
$arguments = @(${nodeArguments.map((argument) => quotePowerShell(argument)).join(", ")})
${canary ? "[Console]::Error.WriteLine('[canary:compile]')" : ""}
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

public static class GoatCitadelAppContainerLauncher {
  private const int EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const int CREATE_SUSPENDED = 0x00000004;
  private const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
  private const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
  private const int STARTF_USESTDHANDLES = 0x00000100;
  private const int JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  private const int JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
  private const int JobObjectExtendedLimitInformation = 9;
  private const int STD_INPUT_HANDLE = -10;
  private const int STD_OUTPUT_HANDLE = -11;
  private const int STD_ERROR_HANDLE = -12;
  private const uint INFINITE = 0xFFFFFFFF;

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern int CreateAppContainerProfile(string pszAppContainerName, string pszDisplayName, string pszDescription, IntPtr pCapabilities, int dwCapabilityCount, out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern int DeriveAppContainerSidFromAppContainerName(string pszAppContainerName, out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern int DeleteAppContainerProfile(string pszAppContainerName);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern IntPtr FreeSid(IntPtr pSid);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr hJob, int jobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, int dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out int lpExitCode);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_CAPABILITIES {
    public IntPtr AppContainerSid;
    public IntPtr Capabilities;
    public int CapabilityCount;
    public int Reserved;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public int LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public int ActiveProcessLimit;
    public long Affinity;
    public int PriorityClass;
    public int SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  public static int Launch(string profileName, string displayName, string workspace, string nodePath, string harnessPath, string[] arguments) {
    ${trace("profile")}
    IntPtr sid;
    int result = CreateAppContainerProfile(profileName, displayName, "GoatCitadel Code Mode temporary sandbox", IntPtr.Zero, 0, out sid);
    if (result != 0) {
      result = DeriveAppContainerSidFromAppContainerName(profileName, out sid);
      if (result != 0) {
        throw new InvalidOperationException("Unable to create or derive AppContainer profile: " + result);
      }
    }

    try {
      ${trace("permissions")}
      GrantWorkspaceAccess(workspace, sid);
      GrantFileAccess(nodePath, sid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
      GrantFileAccess(harnessPath, sid, FileSystemRights.Read | FileSystemRights.Synchronize);

      SECURITY_CAPABILITIES securityCapabilities = new SECURITY_CAPABILITIES();
      securityCapabilities.AppContainerSid = sid;
      securityCapabilities.Capabilities = IntPtr.Zero;
      securityCapabilities.CapabilityCount = 0;

      STARTUPINFOEX startupInfo = new STARTUPINFOEX();
      startupInfo.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      startupInfo.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      startupInfo.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
      startupInfo.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
      startupInfo.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
      IntPtr attributeListSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attributeListSize);
      startupInfo.lpAttributeList = Marshal.AllocHGlobal(attributeListSize);
      if (!InitializeProcThreadAttributeList(startupInfo.lpAttributeList, 2, 0, ref attributeListSize)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed.");
      }

      IntPtr capabilitiesPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
      Marshal.StructureToPtr(securityCapabilities, capabilitiesPtr, false);
      if (!UpdateProcThreadAttribute(startupInfo.lpAttributeList, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES), capabilitiesPtr, new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES))), IntPtr.Zero, IntPtr.Zero)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed.");
      }

      IntPtr handlesPtr = Marshal.AllocHGlobal(IntPtr.Size * 3);
      IntPtr job = IntPtr.Zero;
      PROCESS_INFORMATION processInfo = new PROCESS_INFORMATION();
      bool exited = false;
      try {
        Marshal.Copy(new IntPtr[] { startupInfo.StartupInfo.hStdInput, startupInfo.StartupInfo.hStdOutput, startupInfo.StartupInfo.hStdError }, 0, handlesPtr, 3);
        if (!UpdateProcThreadAttribute(startupInfo.lpAttributeList, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST), handlesPtr, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "Stdio handle allowlist failed.");
        }
        ${trace("job")}
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed.");
        ApplyJobLimits(job);
        string commandLine = BuildCommandLine(nodePath, arguments);
        if (!CreateProcessW(nodePath, commandLine, IntPtr.Zero, IntPtr.Zero, true, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, IntPtr.Zero, workspace, ref startupInfo, out processInfo)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW failed.");
        }
        if (!AssignProcessToJobObject(job, processInfo.hProcess)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed.");
        }
        // No workload instruction runs before the process is inside the bounded job.
        ${trace("resume")}
        if (ResumeThread(processInfo.hThread) == UInt32.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed.");
        if (WaitForSingleObject(processInfo.hProcess, INFINITE) != 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "Process wait failed.");
        int exitCode;
        if (!GetExitCodeProcess(processInfo.hProcess, out exitCode)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed.");
        exited = true;
        return exitCode;
      } finally {
        if (!exited && processInfo.hProcess != IntPtr.Zero) TerminateProcess(processInfo.hProcess, 1);
        if (job != IntPtr.Zero) CloseHandle(job);
        if (processInfo.hThread != IntPtr.Zero) CloseHandle(processInfo.hThread);
        if (processInfo.hProcess != IntPtr.Zero) CloseHandle(processInfo.hProcess);
        Marshal.FreeHGlobal(handlesPtr);
        DeleteProcThreadAttributeList(startupInfo.lpAttributeList);
        Marshal.FreeHGlobal(startupInfo.lpAttributeList);
        Marshal.FreeHGlobal(capabilitiesPtr);
      }
    } finally {
      ${trace("dispose")}
      if (sid != IntPtr.Zero) {
        FreeSid(sid);
      }
      DeleteAppContainerProfile(profileName);
    }
  }

  private static void GrantWorkspaceAccess(string workspace, IntPtr sid) {
    var security = System.IO.Directory.GetAccessControl(workspace);
    var account = new SecurityIdentifier(sid);
    security.AddAccessRule(new FileSystemAccessRule(account, FileSystemRights.Modify | FileSystemRights.Synchronize, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    System.IO.Directory.SetAccessControl(workspace, security);
  }

  private static void GrantFileAccess(string filePath, IntPtr sid, FileSystemRights rights) {
    var security = System.IO.File.GetAccessControl(filePath);
    var account = new SecurityIdentifier(sid);
    security.AddAccessRule(new FileSystemAccessRule(account, rights, AccessControlType.Allow));
    System.IO.File.SetAccessControl(filePath, security);
  }

  private static void ApplyJobLimits(IntPtr job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.JobMemoryLimit = new UIntPtr(${Math.max(256, input.heapMb + 128) * 1024 * 1024}UL);
    IntPtr limitsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
    try {
      Marshal.StructureToPtr(limits, limitsPtr, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, limitsPtr, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed.");
      }
    } finally {
      Marshal.FreeHGlobal(limitsPtr);
    }
  }

  private static string BuildCommandLine(string executable, string[] arguments) {
    StringBuilder builder = new StringBuilder();
    builder.Append(QuoteCommandLineArgument(executable));
    foreach (string argument in arguments) {
      builder.Append(' ');
      builder.Append(QuoteCommandLineArgument(argument));
    }
    return builder.ToString();
  }

  private static string QuoteCommandLineArgument(string value) {
    if (value.Length == 0) {
      return "\"\"";
    }
    StringBuilder builder = new StringBuilder();
    builder.Append('"');
    int backslashes = 0;
    foreach (char character in value) {
      if (character == '\\') {
        backslashes++;
        continue;
      }
      if (character == '"') {
        builder.Append('\\', backslashes * 2 + 1);
        builder.Append('"');
        backslashes = 0;
        continue;
      }
      builder.Append('\\', backslashes);
      builder.Append(character);
      backslashes = 0;
    }
    builder.Append('\\', backslashes * 2);
    builder.Append('"');
    return builder.ToString();
  }
}
"@

exit [GoatCitadelAppContainerLauncher]::Launch($profileName, $displayName, $workspace, $nodePath, $harnessPath, $arguments)
`;
}

function resolveSandboxRelativeArgument(runTempRoot: string, filePath: string): string {
  const relativePath = path.relative(runTempRoot, filePath);
  if (!relativePath.startsWith("..") && !path.isAbsolute(relativePath)) {
    return relativePath || path.basename(filePath);
  }
  return filePath;
}

function buildHarnessEvalBootstrap(harnessPath: string): string {
  return [
    'import fs from "node:fs";',
    `const source = fs.readFileSync(${JSON.stringify(harnessPath)}, "utf8");`,
    'await import(`data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`);',
  ].join(" ");
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
