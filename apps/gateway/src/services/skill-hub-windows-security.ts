import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const OWNER_SID = /^S-\d+(?:-\d+)+$/u;
const MAX_PATH_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
// A cold PowerShell start (antivirus, AMSI, load) can take far longer than a warm request.
const STARTUP_REQUEST_TIMEOUT_MS = 30_000;
// Long enough that a burst of serial requests reuses one worker instead of respawning PowerShell.
const DEFAULT_IDLE_SHUTDOWN_MS = 2_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type SkillHubWindowsAclKind = "directory" | "file";

export interface SkillHubWindowsSecurityPort {
  inspectReparsePoint(absolutePath: string, signal: AbortSignal): Promise<boolean>;
  applyOwnerOnlyAcl(
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<{ ownerSid: string }>;
}

// Errors raised because the worker itself failed (timeout, exit, spawn, stdin or stderr-overflow error). Only these are retried.
const workerFailures = new WeakSet<SkillHubWindowsSecurityError>();

function workerFailure(): SkillHubWindowsSecurityError {
  const error = new SkillHubWindowsSecurityError("command_failed");
  workerFailures.add(error);
  return error;
}

export interface SkillHubWindowsSecurityProtocol {
  request(
    operation: "acl" | "attributes",
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<string>;
}

export class SkillHubWindowsSecurityError extends Error {
  public constructor(public readonly code: "cancelled" | "command_failed" | "invalid_path" | "invalid_response") {
    super("Skill Hub Windows filesystem security operation failed.");
    this.name = "SkillHubWindowsSecurityError";
  }
}

/**
 * Native Windows reparse/ACL primitives behind a static, data-only protocol.
 * Paths are base64 protocol data on stdin and are never interpolated into
 * executable PowerShell text.
 */
export class NodeSkillHubWindowsSecurity implements SkillHubWindowsSecurityPort {
  public constructor(
    private readonly protocol: SkillHubWindowsSecurityProtocol = new PowerShellSkillHubWindowsSecurityProtocol(),
  ) {}

  public async inspectReparsePoint(absolutePath: string, signal: AbortSignal): Promise<boolean> {
    assertRequest(absolutePath, signal);
    const response = await this.safeRequest("attributes", absolutePath, "file", signal);
    if (!/^(?:0|[1-9]\d{0,15})$/u.test(response)) throw new SkillHubWindowsSecurityError("invalid_response");
    const attributes = Number(response);
    if (!Number.isSafeInteger(attributes) || attributes < 0) {
      throw new SkillHubWindowsSecurityError("invalid_response");
    }
    return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0;
  }

  public async applyOwnerOnlyAcl(
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<{ ownerSid: string }> {
    assertRequest(absolutePath, signal);
    const ownerSid = await this.safeRequest("acl", absolutePath, kind, signal);
    if (!OWNER_SID.test(ownerSid)) throw new SkillHubWindowsSecurityError("invalid_response");
    return { ownerSid };
  }

  private async safeRequest(
    operation: "acl" | "attributes",
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const response = await this.protocol.request(operation, absolutePath, kind, signal);
      if (signal.aborted) throw new SkillHubWindowsSecurityError("cancelled");
      return response;
    } catch (error) {
      if (error instanceof SkillHubWindowsSecurityError) throw error;
      if (signal.aborted) throw new SkillHubWindowsSecurityError("cancelled");
      throw new SkillHubWindowsSecurityError("command_failed");
    }
  }
}

interface PendingRequest {
  resolve(value: string): void;
  reject(error: SkillHubWindowsSecurityError): void;
  signal: AbortSignal;
  abortHandler: () => void;
  timeout: ReturnType<typeof setTimeout>;
}

export interface PowerShellSkillHubWindowsSecurityProtocolOptions {
  /**
   * Idle time before the worker process exits; the next request starts a new one.
   * `Infinity` keeps one worker until `dispose()`, for callers that issue many
   * requests in bursts (test suites) and would otherwise respawn PowerShell repeatedly.
   */
  idleShutdownMs?: number;
}

export class PowerShellSkillHubWindowsSecurityProtocol implements SkillHubWindowsSecurityProtocol {
  private readonly idleShutdownMs: number;
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextRequestId = 0;
  private readonly pending = new Map<string, PendingRequest>();
  // Requests the caller cancelled while the worker may still answer them; their late responses are ignored.
  private readonly abandoned = new Map<string, PendingRequest["timeout"]>();
  private stdoutBuffer = "";
  private stderrBytes = 0;
  // True once the current worker has answered a request; reset on every spawn.
  private ready = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(options: PowerShellSkillHubWindowsSecurityProtocolOptions = {}) {
    const idleShutdownMs = options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
    // Node turns a finite timer delay above MAX_TIMER_DELAY_MS into 1ms, which
    // would quietly restore per-request respawns; only Infinity means "never".
    const validFinite = Number.isFinite(idleShutdownMs) && idleShutdownMs >= 0 && idleShutdownMs <= MAX_TIMER_DELAY_MS;
    if (!validFinite && idleShutdownMs !== Number.POSITIVE_INFINITY) {
      throw new TypeError(
        "Skill Hub Windows security idle shutdown must be Infinity or a duration from 0 to 2147483647ms.",
      );
    }
    this.idleShutdownMs = idleShutdownMs;
  }

  /** Stops the worker process and fails any request still waiting on it. */
  public dispose(): void {
    this.failWorker(new SkillHubWindowsSecurityError("cancelled"));
  }

  public async request(
    operation: "acl" | "attributes",
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      return await this.requestOnce(operation, absolutePath, kind, signal);
    } catch (error) {
      // failWorker already stopped the stalled child, so the retry spawns a fresh worker. Both operations are safe
      // to repeat: `attributes` is a read and `acl` reapplies the same owner-only ACL.
      if (!(error instanceof SkillHubWindowsSecurityError) || !workerFailures.has(error) || signal.aborted) throw error;
      return this.requestOnce(operation, absolutePath, kind, signal);
    }
  }

  private async requestOnce(
    operation: "acl" | "attributes",
    absolutePath: string,
    kind: SkillHubWindowsAclKind,
    signal: AbortSignal,
  ): Promise<string> {
    if (process.platform !== "win32") throw new SkillHubWindowsSecurityError("command_failed");
    if (signal.aborted) throw new SkillHubWindowsSecurityError("cancelled");
    const child = this.ensureChild();
    const timeoutMs = this.ready ? REQUEST_TIMEOUT_MS : STARTUP_REQUEST_TIMEOUT_MS;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const requestId = String((this.nextRequestId += 1));
    const encodedPath = Buffer.from(absolutePath, "utf8").toString("base64");
    const line = `${requestId}|${operation}|${kind}|${encodedPath}\n`;

    return new Promise<string>((resolve, reject) => {
      // Cancelling one request must not kill the shared worker or reject the others' requests.
      const abortHandler = () => {
        const pendingRequest = this.pending.get(requestId);
        if (!pendingRequest) return;
        this.pending.delete(requestId);
        this.abandoned.set(requestId, pendingRequest.timeout);
        pendingRequest.signal.removeEventListener("abort", pendingRequest.abortHandler);
        pendingRequest.reject(new SkillHubWindowsSecurityError("cancelled"));
      };
      const timeout = setTimeout(() => this.failWorker(workerFailure()), timeoutMs);
      timeout.unref();
      this.pending.set(requestId, { resolve, reject, signal, abortHandler, timeout });
      signal.addEventListener("abort", abortHandler, { once: true });
      child.stdin.write(line, "utf8", (error) => {
        if (error && this.child === child) this.failWorker(workerFailure());
      });
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed) return this.child;
    this.stdoutBuffer = "";
    this.stderrBytes = 0;
    this.ready = false;
    const child = spawn(
      windowsPowerShellExecutable(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_SECURITY_SCRIPT_ENCODED],
      {
        env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" },
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.handleStdout(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.stderrBytes += chunk.byteLength;
      if (this.stderrBytes > 64 * 1024) this.failWorker(workerFailure());
    });
    const handleWorkerError = () => {
      if (this.child === child) this.failWorker(workerFailure());
    };
    child.stdin.on("error", handleWorkerError);
    child.once("error", handleWorkerError);
    child.once("exit", () => {
      if (this.child !== child) return;
      this.stopChild();
      if (this.pending.size > 0) this.rejectPending(workerFailure());
    });
    return child;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 128 * 1024) {
      this.failWorker(new SkillHubWindowsSecurityError("invalid_response"));
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer
        .slice(0, newline)
        .replace(/\r$/u, "")
        .replace(/^\uFEFF/u, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      this.handleResponseLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleResponseLine(line: string): void {
    const match = /^(\d+)\|(OK|ERR)\|([^\r\n|]*)$/u.exec(line);
    if (!match?.[1] || !match[2]) {
      this.failWorker(new SkillHubWindowsSecurityError("invalid_response"));
      return;
    }
    this.ready = true;
    const pending = this.pending.get(match[1]);
    if (!pending) {
      const abandonedTimeout = this.abandoned.get(match[1]);
      if (abandonedTimeout) {
        clearTimeout(abandonedTimeout);
        this.abandoned.delete(match[1]);
        this.scheduleIdleShutdown();
        return;
      }
      this.failWorker(new SkillHubWindowsSecurityError("invalid_response"));
      return;
    }
    this.pending.delete(match[1]);
    clearTimeout(pending.timeout);
    pending.signal.removeEventListener("abort", pending.abortHandler);
    if (match[2] === "ERR") pending.reject(new SkillHubWindowsSecurityError("command_failed"));
    else pending.resolve(match[3] ?? "");
    this.scheduleIdleShutdown();
  }

  private scheduleIdleShutdown(): void {
    if (
      this.pending.size > 0 ||
      this.abandoned.size > 0 ||
      this.idleTimer ||
      !this.child ||
      !Number.isFinite(this.idleShutdownMs)
    )
      return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size === 0) this.stopChild();
    }, this.idleShutdownMs);
    this.idleTimer.unref();
  }

  private failWorker(error: SkillHubWindowsSecurityError): void {
    this.stopChild();
    this.rejectPending(error);
  }

  private rejectPending(error: SkillHubWindowsSecurityError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.signal.removeEventListener("abort", pending.abortHandler);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private stopChild(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const child = this.child;
    this.child = undefined;
    for (const timeout of this.abandoned.values()) clearTimeout(timeout);
    this.abandoned.clear();
    if (!child) return;
    child.stdin.destroy();
    child.kill();
  }
}

function assertRequest(absolutePath: string, signal: AbortSignal): void {
  if (!signal || typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function") {
    throw new TypeError("Skill Hub Windows security AbortSignal is required.");
  }
  if (signal.aborted) throw new SkillHubWindowsSecurityError("cancelled");
  if (
    typeof absolutePath !== "string" ||
    !path.isAbsolute(absolutePath) ||
    absolutePath.includes("\u0000") ||
    Buffer.byteLength(absolutePath, "utf8") > MAX_PATH_BYTES
  ) {
    throw new SkillHubWindowsSecurityError("invalid_path");
  }
}

function windowsPowerShellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot) || systemRoot.startsWith("\\\\")) {
    throw new SkillHubWindowsSecurityError("command_failed");
  }
  const normalizedRoot = path.win32.resolve(systemRoot);
  if (normalizedRoot !== systemRoot.replace(/[\\/]+$/u, "")) {
    throw new SkillHubWindowsSecurityError("command_failed");
  }
  return path.win32.join(normalizedRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const WINDOWS_SECURITY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Write-Response([string]$Id, [string]$Status, [string]$Value) {
  [Console]::Out.WriteLine($Id + '|' + $Status + '|' + $Value)
  [Console]::Out.Flush()
}
while (($Line = [Console]::In.ReadLine()) -ne $null) {
  $Parts = $Line.Split('|')
  $Id = if ($Parts.Length -gt 0) { $Parts[0] } else { '0' }
  try {
    if ($Parts.Length -ne 4 -or $Id -notmatch '^\d+$') { throw 'invalid protocol' }
    $Operation = $Parts[1]
    $Kind = $Parts[2]
    $Path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Parts[3]))
    $Attributes = [IO.File]::GetAttributes($Path)
    if ($Operation -eq 'attributes') {
      Write-Response $Id 'OK' ([string][int64]$Attributes)
      continue
    }
    if ($Operation -ne 'acl' -or ($Kind -ne 'directory' -and $Kind -ne 'file')) { throw 'invalid operation' }
    if (($Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse rejected' }
    $Owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($null -eq $Owner) { throw 'owner unavailable' }
    $IsDirectory = (($Attributes -band [IO.FileAttributes]::Directory) -ne 0)
    if (($Kind -eq 'directory') -ne $IsDirectory) { throw 'kind mismatch' }
    $Item = if ($Kind -eq 'directory') { [IO.DirectoryInfo]::new($Path) } else { [IO.FileInfo]::new($Path) }
    $Acl = $Item.GetAccessControl()
    $Acl.SetAccessRuleProtection($true, $false)
    foreach ($Rule in @($Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
      [void]$Acl.RemoveAccessRuleSpecific($Rule)
    }
    $Inheritance = if ($Kind -eq 'directory') {
      [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else { [Security.AccessControl.InheritanceFlags]::None }
    $Rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $Owner,
      [Security.AccessControl.FileSystemRights]::FullControl,
      $Inheritance,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    [void]$Acl.AddAccessRule($Rule)
    # Reassigning even the current owner needs WRITE_OWNER, separate from permission to change the ACL.
    if ($Acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $Owner.Value) {
      $Acl.SetOwner($Owner)
    }
    $Item.SetAccessControl($Acl)
    $VerifiedItem = if ($Kind -eq 'directory') { [IO.DirectoryInfo]::new($Path) } else { [IO.FileInfo]::new($Path) }
    $Verified = $VerifiedItem.GetAccessControl()
    $VerifiedOwner = $Verified.GetOwner([Security.Principal.SecurityIdentifier])
    $VerifiedRules = @($Verified.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (-not $Verified.AreAccessRulesProtected -or $VerifiedOwner.Value -ne $Owner.Value -or $VerifiedRules.Count -ne 1) {
      throw 'ACL verification failed'
    }
    $VerifiedRule = $VerifiedRules[0]
    if (
      $VerifiedRule.IsInherited -or
      $VerifiedRule.IdentityReference.Value -ne $Owner.Value -or
      $VerifiedRule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
      $VerifiedRule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
      $VerifiedRule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or
      $VerifiedRule.InheritanceFlags -ne $Inheritance
    ) { throw 'ACL rule verification failed' }
    $VerifiedAttributes = [IO.File]::GetAttributes($Path)
    if (($VerifiedAttributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse rejected' }
    Write-Response $Id 'OK' $Owner.Value
  } catch { Write-Response $Id 'ERR' '' }
}
`;

const WINDOWS_SECURITY_SCRIPT_ENCODED = Buffer.from(WINDOWS_SECURITY_SCRIPT, "utf16le").toString("base64");
