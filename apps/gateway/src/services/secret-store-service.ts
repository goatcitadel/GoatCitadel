import { execFile, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoatError } from "@goatcitadel/contracts";
import { withKeyCreationLock } from "./key-creation-lock.js";
import { WINDOWS_CREDENTIAL_DELETE_SCRIPT } from "./windows-credential-delete.js";
import {
  WINDOWS_CREDENTIAL_CUSTODY_READ_SCRIPT,
  WINDOWS_CREDENTIAL_CUSTODY_WRITE_SCRIPT,
  WINDOWS_CREDENTIAL_CUSTODY_DELETE_SCRIPT,
  WINDOWS_CREDENTIAL_UTF8_STDIN_SCRIPT,
  WINDOWS_DESKTOP_CREDENTIAL_RESOURCE,
} from "./windows-credential-custody.js";
import {
  decodeMcpCredentialReceipt,
  encodeMcpCredentialReceipt,
  isMcpCredentialWriteId,
  isMcpReceiptAccount,
} from "./mcp-credential-receipt.js";
import { WINDOWS_CREDENTIAL_RECEIPT_SCRIPT } from "./windows-credential-write-receipt.js";

const SECRET_SERVICE = "goatcitadel";
const DISABLE_SECRET_STORE_ENV = "GOATCITADEL_DISABLE_SECRET_STORE";
// Bound how long a credential helper may run.
const WINDOWS_CREDENTIAL_TIMEOUT_MS = 10000;
const NATIVE_WINDOWS_READ_TIMEOUT_MS = 1000;
const credentialReadTiming = channel("goatcitadel.windows-credential-read");
const WINDOWS_CREDENTIAL_READ_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null
$vault = [Windows.Security.Credentials.PasswordVault]::new()
try {
  $credential = $vault.Retrieve($env:GOATCITADEL_SECRET_SERVICE, $env:GOATCITADEL_SECRET_ACCOUNT)
} catch {
  if ($_.Exception.GetBaseException().HResult -eq -2147023728) { exit 3 }
  [Console]::Error.WriteLine('Windows credential read failed.')
  exit 1
}
try {
  $credential.RetrievePassword()
  Write-Output $credential.Password
} catch {
  [Console]::Error.WriteLine('Windows credential read failed.')
  exit 1
}
`,
];

export type SecretSource = "none" | "keychain";

export interface ProviderSecretStatus {
  providerId: string;
  hasSecret: boolean;
  source: SecretSource;
}

export class SecretStoreUnavailableError extends GoatError {
  readonly code = "SECRET_STORE_UNAVAILABLE" as const;
  readonly httpStatus = 503;
  public constructor(message: string) {
    super(message);
  }
}

/** An `offThreadOnly` read was asked for where the keychain read would block the event loop. */
export class SecretStoreReadWouldBlockError extends Error {
  public constructor() {
    super("This keychain backend has no off-thread read.");
    this.name = "SecretStoreReadWouldBlockError";
  }
}

export class CredentialWriteUncertainError extends Error {
  constructor(cause: unknown) {
    super("Credential write custody changed or ownership was not acknowledged; retain its staged slots.", { cause });
    this.name = "CredentialWriteUncertainError";
  }
}

export function isSecretStoreUnavailableLikeError(error: unknown): boolean {
  if (error instanceof SecretStoreUnavailableError || error instanceof CredentialWriteUncertainError) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return [
    /secure keychain is unavailable/i,
    /secret store unavailable/i,
    /passwordvault/i,
    /windows\.security\.credentials/i,
    /system\.runtime\.windowsruntime/i,
  ].some((pattern) => pattern.test(error.message));
}

export class SecretStoreService {
  private readonly windowsResource = windowsSecretResource();

  public isAvailable(): boolean {
    if (isSecretStoreExplicitlyDisabled()) {
      return false;
    }
    if (process.platform === "win32") {
      return hasCommand("powershell");
    }
    if (process.platform === "darwin") {
      return hasCommand("security");
    }
    return hasCommand("secret-tool");
  }

  /**
   * Whether non-interactive writes can keep the raw value out of both argv and
   * the child-process environment. The current macOS `security(1)` adapter
   * cannot meet that stronger custody contract, so Chat-hosted configuration
   * must fail closed there until a native keychain adapter replaces it.
   */
  public isWriteCustodySafe(): boolean {
    return process.platform !== "darwin";
  }

  public setProviderApiKey(providerId: string, apiKey: string): void {
    assertProviderId(providerId);
    if (!apiKey.trim()) {
      throw new Error("apiKey must not be empty");
    }
    this.setSecret(providerAccount(providerId), apiKey);
  }

  public getProviderApiKey(providerId: string): string | undefined {
    assertProviderId(providerId);
    return this.getSecret(providerAccount(providerId));
  }

  /**
   * Only the Windows read runs off the event loop; macOS and Linux fall back to the synchronous
   * CLI read. With `offThreadOnly`, those platforms reject with SecretStoreReadWouldBlockError
   * instead of blocking.
   */
  public async getProviderApiKeyAsync(
    providerId: string,
    options: { offThreadOnly?: boolean } = {},
  ): Promise<string | undefined> {
    if (process.platform !== "win32") {
      if (options.offThreadOnly) throw new SecretStoreReadWouldBlockError();
      return this.getProviderApiKey(providerId);
    }
    assertProviderId(providerId);
    return this.getSecretAsync(providerAccount(providerId));
  }

  public deleteProviderApiKey(providerId: string): void {
    assertProviderId(providerId);
    this.deleteSecret(providerAccount(providerId));
  }

  public setSecret(account: string, secret: string): void {
    assertSecretAccount(account);
    if (isMcpReceiptAccount(account)) throw new Error("MCP receipt slots require their staged custody writer.");
    if (!secret.trim()) {
      throw new Error("secret must not be empty");
    }
    this.assertAvailable();
    if (process.platform === "win32") {
      this.setWindowsCredential(account, secret);
      return;
    }
    if (process.platform === "darwin") {
      this.setMacCredential(account, secret);
      return;
    }
    this.setLinuxCredential(account, secret);
  }

  public getSecret(account: string): string | undefined {
    assertSecretAccount(account);
    this.assertAvailable();
    const value =
      process.platform === "win32"
        ? this.getWindowsCredential(account)
        : process.platform === "darwin"
          ? this.getMacCredential(account)
          : this.getLinuxCredential(account);
    return unwrapCredential(account, value);
  }

  /**
   * A read that never reports a failure as absence: undefined only when the key store confirms there is no
   * entry. An entry with no value, or a lookup that failed in any way, throws. Callers that would create a
   * replacement on a miss must use this instead of `getSecret`.
   */
  public async lookupSecret(account: string): Promise<string | undefined> {
    assertSecretAccount(account);
    this.assertAvailable();
    const read =
      process.platform === "win32" ? await this.readWindowsCredentialAsync(account) : this.readCredential(account);
    if (!read.found) return undefined;
    if (!read.value) throw new SecretStoreUnavailableError("The key store entry has no value.");
    return unwrapCredential(account, read.value);
  }

  /**
   * Writes an entry that must not exist yet. Windows refuses an occupied entry inside the write itself; the
   * other backends have no such write, so theirs is checked and written under a lock between processes. Callers
   * must read the entry back.
   */
  public createSecret(account: string, secret: string): void {
    if (process.platform === "win32") {
      const custodyId = this.getCredentialCustodyId();
      if (!custodyId) throw new SecretStoreUnavailableError("Windows credential custody was not acknowledged.");
      this.setSecretForCustody(account, secret, custodyId);
      return;
    }
    withKeyCreationLock(() => {
      if (this.readCredential(account).found) throw new Error("The key store entry already exists.");
      this.setSecret(account, secret);
    });
  }

  /** macOS and Linux. Like `lookupSecret`, it never reports a failed read as absence. */
  private readCredential(account: string): CredentialRead {
    return process.platform === "darwin" ? this.readMacCredential(account) : this.readLinuxCredential(account);
  }

  /** Let Windows PasswordVault reads overlap other Gateway work. */
  public async getSecretAsync(account: string): Promise<string | undefined> {
    if (process.platform !== "win32") return this.getSecret(account);
    const read = await this.readWindowsCredentialAsync(account);
    return read.found ? unwrapCredential(account, read.value) : undefined;
  }

  private async readWindowsCredentialAsync(account: string): Promise<CredentialRead> {
    assertSecretAccount(account);
    if (!isSecretStoreExplicitlyDisabled() && this.windowsResource !== SECRET_SERVICE) {
      const helper = resolveNativeWindowsCredentialReader();
      if (helper) {
        const startedAt = performance.now();
        const result = await readNativeWindowsCredential(helper, this.windowsCredentialReadEnv(account));
        if (credentialReadTiming.hasSubscribers) {
          credentialReadTiming.publish({
            backend: "native",
            outcome: result.status,
            durationMs: performance.now() - startedAt,
          });
        }
        if (result.status === "missing") return { found: false };
        if (result.status === "found") return { found: true, value: result.value };
      }
    }
    this.assertAvailable();
    const startedAt = performance.now();
    const read = new Promise<CredentialRead>((resolve, reject) => {
      execFile(
        "powershell",
        WINDOWS_CREDENTIAL_READ_ARGS,
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: WINDOWS_CREDENTIAL_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
          env: { ...minimalHelperEnv(), ...this.windowsCredentialReadEnv(account) },
        },
        (error, stdout) => {
          if (error?.code === 3) resolve({ found: false });
          else if (error) reject(new SecretStoreUnavailableError("Windows credential read failed."));
          else resolve({ found: true, value: readWindowsCredentialOutput(stdout) });
        },
      );
    });
    try {
      return await read;
    } finally {
      if (credentialReadTiming.hasSubscribers) {
        credentialReadTiming.publish({ backend: "powershell", durationMs: performance.now() - startedAt });
      }
    }
  }

  public deleteSecret(account: string): void {
    assertSecretAccount(account);
    if (isMcpReceiptAccount(account)) throw new Error("MCP receipt slots require their canonical retirement owner.");
    this.assertAvailable();
    if (process.platform === "win32") {
      this.deleteWindowsCredential(account);
      return;
    }
    if (process.platform === "darwin") {
      this.deleteMacCredential(account);
      return;
    }
    this.deleteLinuxCredential(account);
  }

  /** Host/principal identity for the Windows PasswordVault helper. Other
   * backends remain usable, but cannot authorize automatic MCP retirement. */
  public getCredentialCustodyId(): string | undefined {
    if (process.platform !== "win32") return undefined;
    this.assertAvailable();
    const result = runCommand(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CREDENTIAL_CUSTODY_READ_SCRIPT],
      { GOATCITADEL_SECRET_SERVICE: this.windowsResource },
      { timeoutMs: 10000 },
    );
    const custodyId = result.stdout.trim();
    if (!/^[a-f0-9]{64}$/u.test(custodyId))
      throw new SecretStoreUnavailableError("Windows credential custody was not acknowledged.");
    return custodyId;
  }

  /** Immutable MCP slots are written only by their captured OS custodian. */
  public supportsCredentialWriteReceipts(): boolean {
    return process.platform === "win32";
  }

  public setSecretForCustody(account: string, secret: string, custodyId: string, writeId?: string): void {
    assertSecretAccount(account);
    if (!secret.trim()) throw new Error("secret must not be empty");
    try {
      if (process.platform !== "win32" || !/^[a-f0-9]{64}$/u.test(custodyId))
        throw new SecretStoreUnavailableError("Credential write requires its supported OS custodian.");
      this.assertAvailable();
      const input = isMcpReceiptAccount(account) ? encodeMcpCredentialReceipt(secret, writeId!) : secret;
      if (!isMcpReceiptAccount(account) && writeId !== undefined)
        throw new Error("Credential write receipt requires a versioned slot.");
      const result = runCommand(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CREDENTIAL_CUSTODY_WRITE_SCRIPT],
        {
          GOATCITADEL_SECRET_SERVICE: this.windowsResource,
          GOATCITADEL_SECRET_ACCOUNT: account,
          GOATCITADEL_SECRET_CUSTODY: custodyId,
        },
        { stdin: input, timeoutMs: 10000, allowExitCodes: [4] },
      );
      if (result.status !== 0 || result.stdout.trim() !== "ok")
        throw new SecretStoreUnavailableError("Credential write custody changed or was not acknowledged.");
    } catch (error) {
      // An occupied slot or an interrupted helper does not prove ownership.
      // The staging owner must preserve every potentially affected version.
      throw new CredentialWriteUncertainError(error);
    }
  }

  /** Absence in another keychain cannot acknowledge deletion in the owner. */
  public hasCredentialWriteReceipt(account: string, custodyId: string, writeId: string): boolean {
    return this.credentialReceiptAction(account, custodyId, writeId, "inspect") === "written";
  }

  private credentialReceiptAction(
    account: string,
    custodyId: string | null,
    writeId: string | null | undefined,
    action: "inspect" | "remove",
  ): string {
    assertSecretAccount(account);
    if (process.platform !== "win32" || custodyId === null || !isMcpCredentialWriteId(writeId)) return "unavailable";
    if (!isMcpReceiptAccount(account) || !/^[a-f0-9]{64}$/u.test(custodyId))
      throw new Error("Invalid credential receipt binding.");
    this.assertAvailable();
    const result = runCommand(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CREDENTIAL_RECEIPT_SCRIPT],
      {
        GOATCITADEL_SECRET_SERVICE: this.windowsResource,
        GOATCITADEL_SECRET_ACCOUNT: account,
        GOATCITADEL_SECRET_CUSTODY: custodyId,
        GOATCITADEL_SECRET_WRITE_ID: writeId,
        GOATCITADEL_SECRET_RECEIPT_ACTION: action,
      },
      { timeoutMs: 10000, allowExitCodes: [4] },
    );
    const status = result.stdout.trim();
    if (result.status === 4 && status === "custody_mismatch") return "unavailable";
    if (
      result.status !== 0 ||
      !(action === "inspect" ? ["written", "absent", "mismatch"] : ["ok", "absent", "mismatch"]).includes(status)
    )
      throw new Error("Credential receipt was not acknowledged by its OS custodian.");
    return status;
  }

  public deleteSecretForCustody(account: string, custodyId: string | null, writeId?: string | null): boolean {
    assertSecretAccount(account);
    if (isMcpReceiptAccount(account))
      return ["ok", "absent"].includes(this.credentialReceiptAction(account, custodyId, writeId, "remove"));
    if (custodyId === null || process.platform !== "win32") return false;
    if (!/^[a-f0-9]{64}$/u.test(custodyId)) throw new Error("Invalid credential custody binding.");
    this.assertAvailable();
    const result = runCommand(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CREDENTIAL_CUSTODY_DELETE_SCRIPT],
      {
        GOATCITADEL_SECRET_SERVICE: this.windowsResource,
        GOATCITADEL_SECRET_ACCOUNT: account,
        GOATCITADEL_SECRET_CUSTODY: custodyId,
      },
      { timeoutMs: 10000, allowExitCodes: [4] },
    );
    if (result.status === 4 && result.stdout.trim() === "custody_mismatch") return false;
    if (result.status !== 0 || !["ok", "absent"].includes(result.stdout.trim()))
      throw new Error("Credential deletion was not acknowledged by its OS custodian.");
    return true;
  }

  public status(providerId: string): ProviderSecretStatus {
    assertProviderId(providerId);
    try {
      const value = this.getProviderApiKey(providerId);
      if (value && value.trim()) {
        return { providerId, hasSecret: true, source: "keychain" };
      }
      return { providerId, hasSecret: false, source: "none" };
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) {
        return { providerId, hasSecret: false, source: "none" };
      }
      return { providerId, hasSecret: false, source: "none" };
    }
  }

  private assertAvailable(): void {
    if (!this.isAvailable()) {
      throw new SecretStoreUnavailableError("OS keychain backend is unavailable on this host");
    }
  }

  private setWindowsCredential(account: string, secret: string): void {
    const script = `
$ErrorActionPreference = 'Stop'
try {
  [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null
  [Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null
  ${WINDOWS_CREDENTIAL_UTF8_STDIN_SCRIPT}
  $vault = [Windows.Security.Credentials.PasswordVault]::new()
  $credential = [Windows.Security.Credentials.PasswordCredential]::new($env:GOATCITADEL_SECRET_SERVICE, $env:GOATCITADEL_SECRET_ACCOUNT, $secretValue)
  $null = $vault.Add($credential)
  Write-Output 'ok'
} catch { [Console]::Error.WriteLine('Windows credential write failed.'); exit 1 }
`;
    const result = runCommand(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        GOATCITADEL_SECRET_SERVICE: this.windowsResource,
        GOATCITADEL_SECRET_ACCOUNT: account,
      },
      { stdin: secret, timeoutMs: WINDOWS_CREDENTIAL_TIMEOUT_MS },
    );
    if (result.stdout.trim() !== "ok")
      throw new SecretStoreUnavailableError("Windows credential write was not acknowledged.");
  }

  private getWindowsCredential(account: string): string | undefined {
    const result = runCommand("powershell", WINDOWS_CREDENTIAL_READ_ARGS, this.windowsCredentialReadEnv(account), {
      allowExitCodes: [3],
      timeoutMs: WINDOWS_CREDENTIAL_TIMEOUT_MS,
    });
    if (result.status === 3) {
      return undefined;
    }
    return readWindowsCredentialOutput(result.stdout);
  }

  private windowsCredentialReadEnv(account: string): Record<string, string> {
    return { GOATCITADEL_SECRET_SERVICE: this.windowsResource, GOATCITADEL_SECRET_ACCOUNT: account };
  }

  private deleteWindowsCredential(account: string): void {
    const result = runCommand(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_CREDENTIAL_DELETE_SCRIPT],
      {
        GOATCITADEL_SECRET_SERVICE: this.windowsResource,
        GOATCITADEL_SECRET_ACCOUNT: account,
      },
      { timeoutMs: 10000 },
    );
    if (!["ok", "absent"].includes(result.stdout.trim()))
      throw new Error("Windows credential deletion was not acknowledged.");
  }

  private setMacCredential(account: string, secret: string): void {
    // SECURITY (low-severity hardening): `security add-generic-password` only
    // accepts the password as the `-w <secret>` argv value. macOS `security(1)`
    // has no documented way to read the password for *add-generic-password*
    // from stdin in a non-interactive (non-TTY) child process — `-w` with no
    // value prompts only on an interactive terminal, which `spawnSync` never
    // provides. (The Linux `secret-tool` and Windows PasswordVault paths above
    // do keep the secret off argv via stdin/env respectively.)
    //
    // Because of that platform limitation we keep the secret on argv, which is
    // briefly visible to a same-user `ps` on this host during the call. We
    // accept that narrow, local-only window here and instead guarantee the
    // *error* path can never widen the exposure: a non-zero exit must not echo
    // argv (and therefore the secret). `runCommand` already builds its message
    // from stderr/stdout only, but we sanitize defensively so any future change
    // to its error shape cannot leak the value.
    try {
      runCommand("security", ["add-generic-password", "-a", account, "-s", SECRET_SERVICE, "-w", secret, "-U"]);
    } catch (error) {
      // The helper may echo its arguments, including the value passed to -w.
      // Keep only the redacted message so error inspection cannot expose the original.
      const message = error instanceof Error ? error.message : "macOS credential write failed.";
      // eslint-disable-next-line preserve-caught-error -- The original helper error may contain the credential.
      throw new Error(redactSecretFromMessage(message, secret));
    }
  }

  private getMacCredential(account: string): string | undefined {
    const read = this.readMacCredential(account);
    return read.found ? read.value : undefined;
  }

  private readMacCredential(account: string): CredentialRead {
    const result = runCommand(
      "security",
      ["find-generic-password", "-a", account, "-s", SECRET_SERVICE, "-w"],
      undefined,
      { allowExitCodes: [44] },
    );
    if (result.status === 44) {
      return { found: false };
    }
    // Apple's security -w appends one LF to its output.
    const value = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return { found: true, value: value || undefined };
  }

  private deleteMacCredential(account: string): void {
    runCommand("security", ["delete-generic-password", "-a", account, "-s", SECRET_SERVICE], undefined, {
      allowExitCodes: [44],
    });
  }

  private setLinuxCredential(account: string, secret: string): void {
    runCommand(
      "secret-tool",
      ["store", "--label", "GoatCitadel Provider Secret", "service", SECRET_SERVICE, "account", account],
      undefined,
      { stdin: secret },
    );
  }

  private getLinuxCredential(account: string): string | undefined {
    const result = runCommand("secret-tool", ["lookup", "service", SECRET_SERVICE, "account", account], undefined, {
      allowExitCodes: [1],
    });
    if (result.status === 1) {
      return undefined;
    }
    // libsecret writes the password bytes without a delimiter when stdout is piped.
    return result.stdout || undefined;
  }

  /** secret-tool exits 1 both for no match and for a failed lookup; only a failure writes to stderr. */
  private readLinuxCredential(account: string): CredentialRead {
    const result = runCommand("secret-tool", ["lookup", "service", SECRET_SERVICE, "account", account], undefined, {
      allowExitCodes: [1],
    });
    if (result.stderr.trim()) throw new SecretStoreUnavailableError("The key store lookup failed.");
    return result.status === 1 ? { found: false } : { found: true, value: result.stdout || undefined };
  }

  private deleteLinuxCredential(account: string): void {
    runCommand("secret-tool", ["clear", "service", SECRET_SERVICE, "account", account], undefined, {
      allowExitCodes: [1],
    });
  }
}

function providerAccount(providerId: string): string {
  return `provider:${providerId.trim().toLowerCase()}`;
}

function resolveNativeWindowsCredentialReader(): string | undefined {
  if (process.arch !== "x64" || process.env.GOATCITADEL_NATIVE_WINDOWS_CREDENTIAL_READ !== "1") return undefined;
  // Both the compiled Gateway and its Node executable must be from the same installed app.
  const appDir = fileURLToPath(new URL("../../../", import.meta.url));
  const bundledNode = path.join(appDir, "runtime", "node", "node.exe");
  if (path.resolve(process.execPath).toLowerCase() !== bundledNode.toLowerCase()) return undefined;
  return path.join(appDir, "desktop", "GoatCitadel-Credential-Read.exe");
}

type CredentialRead = { found: false } | { found: true; value: string | undefined };

type NativeWindowsRead = { status: "missing" | "unavailable" } | { status: "found"; value: string | undefined };

function readNativeWindowsCredential(helper: string, lookup: Record<string, string>): Promise<NativeWindowsRead> {
  return new Promise((resolve) => {
    execFile(
      helper,
      [],
      {
        encoding: "buffer",
        windowsHide: true,
        timeout: NATIVE_WINDOWS_READ_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        env: { ...minimalHelperEnv(), ...lookup },
      },
      (error, stdout, stderr) => {
        if (stderr.length || (error && (error.code !== 3 || stdout.length))) {
          resolve({ status: "unavailable" });
        } else if (error) {
          resolve({ status: "missing" });
        } else {
          try {
            const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
            resolve({ status: "found", value: value || undefined });
          } catch {
            resolve({ status: "unavailable" });
          }
        }
      },
    );
  });
}

function readWindowsCredentialOutput(stdout: string): string | undefined {
  // PowerShell Write-Output adds a line terminator. The stored value may end in one too.
  return stdout.replace(/\r?\n$/u, "") || undefined;
}

function unwrapCredential(account: string, value: string | undefined): string | undefined {
  return value !== undefined && isMcpReceiptAccount(account) ? decodeMcpCredentialReceipt(value).secret : value;
}

function assertProviderId(providerId: string): void {
  if (!providerId.trim()) {
    throw new Error("providerId is required");
  }
}

function assertSecretAccount(account: string): void {
  if (!account.trim()) {
    throw new Error("secret account is required");
  }
}

const commandAvailability = new Map<string, boolean>();

/** Test hook: command availability is memoized for the process lifetime. */
export function resetCommandAvailabilityCache(): void {
  commandAvailability.clear();
}

function hasCommand(command: string): boolean {
  const cacheKey = `${process.platform}:${command}`;
  const cached = commandAvailability.get(cacheKey);
  if (cached !== undefined) return cached;
  const available = probeCommand(command);
  commandAvailability.set(cacheKey, available);
  return available;
}

function probeCommand(command: string): boolean {
  const whichCommand = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(whichCommand, [command], {
    stdio: "ignore",
    // Packaged desktop helpers must never allocate or activate a console window.
    windowsHide: true,
  });
  return result.status === 0;
}

interface RunOptions {
  timeoutMs?: number;
  allowExitCodes?: number[];
  stdin?: string;
}

// Exported for testability: lets tests assert the exact child-process env without
// reaching through every platform-specific keychain method.
export function runCommand(
  command: string,
  args: string[],
  envOverrides?: Record<string, string>,
  options: RunOptions = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    // PasswordVault and other keychain helpers run behind a windowed desktop host.
    windowsHide: true,
    // SECURITY: do NOT spread `process.env` into these OS keychain-helper child
    // processes. The parent env carries provider API keys, GOATCITADEL_AUTH_TOKEN,
    // mesh join tokens, etc.; spreading it would expose every secret to the helper
    // subprocess (visible via same-user `ps` / OS process-environment logging) —
    // a leak in the secret-management layer itself. Instead pass only a minimal
    // allowlist of locator/runtime vars the helpers genuinely need to be found and
    // run (PowerShell on Windows, `security` on macOS, `secret-tool` on Linux),
    // plus explicit non-secret per-call locator overrides. Raw values use stdin.
    env: {
      ...minimalHelperEnv(command),
      ...(envOverrides ?? {}),
    },
    input: options.stdin,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, maxBuffer: 64 * 1024 }),
  });
  if (result.error || result.status === null) {
    throw new Error(`${command} failed to run to completion.`);
  }
  const status = result.status;
  const allowed = new Set([0, ...(options.allowExitCodes ?? [])]);
  if (!allowed.has(status)) {
    const stderr = (result.stderr ?? "").trim();
    const stdout = (result.stdout ?? "").trim();
    const details = stderr || stdout || `exit code ${status}`;
    throw new Error(`${command} failed: ${details}`);
  }
  return {
    status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

// Minimal allowlist of OS environment variables the keychain helpers need to be
// located and to run. Windows resolves `powershell` via PATH/PATHEXT and needs
// SystemRoot/windir/ComSpec; macOS `security` and Linux `secret-tool` need
// PATH/HOME. The Linux secret-tool also needs the user's session bus locators.
// The helper receives only these allowlisted variables and explicit overrides.
const HELPER_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "ComSpec",
];

function minimalHelperEnv(command?: string): Record<string, string> {
  const env: Record<string, string> = {};
  const keys =
    command === "secret-tool" && process.platform === "linux"
      ? [...HELPER_ENV_ALLOWLIST, "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]
      : HELPER_ENV_ALLOWLIST;
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

// Installed Windows profiles can switch without reading or deleting secrets
// from the older shared vault resource. Restores reselect the same resource.
function windowsSecretResource(): string {
  const resource = process.platform === "win32" ? process.env.GOATCITADEL_WINDOWS_PROFILE_RESOURCE : undefined;
  if (!resource) return SECRET_SERVICE;
  if (!WINDOWS_DESKTOP_CREDENTIAL_RESOURCE.test(resource)) {
    throw new SecretStoreUnavailableError("The installed Windows credential profile is invalid.");
  }
  return resource;
}

function isSecretStoreExplicitlyDisabled(): boolean {
  const raw = process.env[DISABLE_SECRET_STORE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

// Defensive guard for the macOS keychain-write error path: if a secret value
// (which is unavoidably passed on argv to `security add-generic-password`) ever
// appears in an error message, replace it so the secret never reaches logs or
// callers. Returns the message unchanged when the secret is absent.
function redactSecretFromMessage(message: string, secret: string): string {
  if (!secret || !message.includes(secret)) {
    return message;
  }
  return message.split(secret).join("[redacted]");
}
