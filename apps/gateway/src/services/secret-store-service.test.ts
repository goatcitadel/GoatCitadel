import { execFile, spawnSync, type ExecFileException } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SecretStoreService,
  SecretStoreUnavailableError,
  isSecretStoreUnavailableLikeError,
  resetCommandAvailabilityCache,
  runCommand,
} from "./secret-store-service.js";
import { encodeMcpCredentialReceipt } from "./mcp-credential-receipt.js";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  spawnSync: vi.fn(),
}));

const execFileMock = vi.mocked(execFile);
const spawnSyncMock = vi.mocked(spawnSync);
type KeychainReadCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;
type NativeReadCallback = (error: ExecFileException | null, stdout: Buffer, stderr: Buffer) => void;
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
const originalDisableSecretStore = process.env.GOATCITADEL_DISABLE_SECRET_STORE;
const homes: string[] = [];

beforeEach(() => {
  delete process.env.GOATCITADEL_DISABLE_SECRET_STORE;
  resetCommandAvailabilityCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  execFileMock.mockReset();
  spawnSyncMock.mockReset();
  Object.defineProperty(process, "execPath", originalExecPath);
  Object.defineProperty(process, "arch", originalArch);
  if (originalPlatform) {
    Object.defineProperty(process, "platform", originalPlatform);
  }
  if (originalDisableSecretStore === undefined) {
    delete process.env.GOATCITADEL_DISABLE_SECRET_STORE;
  } else {
    process.env.GOATCITADEL_DISABLE_SECRET_STORE = originalDisableSecretStore;
  }
});

/** Points the user's home folder at an empty one, so a test never writes to the real one. */
async function useOwnHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "goatcitadel-key-home-"));
  homes.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  return home;
}

function enablePackagedNativeRead(): string {
  setPlatform("win32");
  Object.defineProperty(process, "arch", { ...originalArch, value: "x64" });
  Object.defineProperty(process, "execPath", {
    ...originalExecPath,
    value: fileURLToPath(new URL("../../../runtime/node/node.exe", import.meta.url)),
  });
  const profile = `goatcitadel.desktop.${"a".repeat(64)}.11111111-2222-4333-8444-555555555555`;
  vi.stubEnv("GOATCITADEL_WINDOWS_PROFILE_RESOURCE", profile);
  vi.stubEnv("GOATCITADEL_NATIVE_WINDOWS_CREDENTIAL_READ", "1");
  return profile;
}

describe("SecretStoreService", () => {
  it("reads the selected Windows vault without synchronously starting PowerShell", async () => {
    setPlatform("win32");
    const profile = `goatcitadel.desktop.${"a".repeat(64)}.11111111-2222-4333-8444-555555555555`;
    vi.stubEnv("GOATCITADEL_WINDOWS_PROFILE_RESOURCE", profile);
    vi.stubEnv("GOATCITADEL_AUTH_TOKEN", "fixture-parent-secret");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    const service = new SecretStoreService();
    const pending = service.getSecretAsync("provider:openai-codex:oauth");
    expect(spawnSyncMock.mock.calls.map(([command]) => command)).toEqual(["where"]);
    const [command, args, options, callback] = execFileMock.mock.calls[0]!;
    expect(command).toBe("powershell");
    expect(args?.at(-1)).toContain("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)");
    expect(options).toMatchObject({
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: {
        GOATCITADEL_SECRET_SERVICE: profile,
        GOATCITADEL_SECRET_ACCOUNT: "provider:openai-codex:oauth",
      },
    });
    expect(JSON.stringify(options)).not.toContain("fixture-parent-secret");
    (callback as KeychainReadCallback)(null, "fixture-access\r\n", "");
    await expect(pending).resolves.toBe("fixture-access");
  });

  it("uses the packaged native reader with only the selected lookup and preserves Unicode", async () => {
    const profile = enablePackagedNativeRead();
    vi.stubEnv("GOATCITADEL_AUTH_TOKEN", "fixture-parent-secret");
    const account = "provider:openai-codex:oauth";
    const pending = new SecretStoreService().getSecretAsync(account);
    const [command, args, options, callback] = execFileMock.mock.calls[0]!;
    expect(command).toBe(fileURLToPath(new URL("../../../desktop/GoatCitadel-Credential-Read.exe", import.meta.url)));
    expect(args).toEqual([]);
    expect(options).toMatchObject({
      encoding: "buffer",
      timeout: 1000,
      windowsHide: true,
      env: {
        GOATCITADEL_SECRET_SERVICE: profile,
        GOATCITADEL_SECRET_ACCOUNT: account,
      },
    });
    expect(JSON.stringify(options)).not.toContain("fixture-parent-secret");
    (callback as NativeReadCallback)(null, Buffer.from(" 秘密 café \n"), Buffer.alloc(0));
    await expect(pending).resolves.toBe(" 秘密 café \n");
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a confirmed native miss and falls back for an unavailable or malformed reader", async () => {
    const profile = enablePackagedNativeRead();
    const service = new SecretStoreService();
    const missing = service.getSecretAsync("test:missing");
    (execFileMock.mock.calls[0]![3] as NativeReadCallback)(
      Object.assign(new Error(), { code: 3 }),
      Buffer.alloc(0),
      Buffer.alloc(0),
    );
    await expect(missing).resolves.toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    const unavailable = service.getSecretAsync("test:malformed");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    (execFileMock.mock.calls[1]![3] as NativeReadCallback)(null, Buffer.from([0xff]), Buffer.alloc(0));
    await vi.waitFor(() => expect(execFileMock).toHaveBeenCalledTimes(3));
    const [command, , options, callback] = execFileMock.mock.calls[2]!;
    expect(command).toBe("powershell");
    expect(options).toMatchObject({
      env: {
        GOATCITADEL_SECRET_SERVICE: profile,
        GOATCITADEL_SECRET_ACCOUNT: "test:malformed",
      },
    });
    (callback as KeychainReadCallback)(null, " fallback fixture \n\r\n", "");
    await expect(unavailable).resolves.toBe(" fallback fixture \n");
  });

  it("respects explicit keychain disablement even when the packaged pilot is enabled", async () => {
    enablePackagedNativeRead();
    vi.stubEnv("GOATCITADEL_DISABLE_SECRET_STORE", "1");
    await expect(new SecretStoreService().getSecretAsync("test:disabled")).rejects.toBeInstanceOf(
      SecretStoreUnavailableError,
    );
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("handles an absent Windows credential and redacts helper failures", async () => {
    setPlatform("win32");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    const service = new SecretStoreService();
    const missing = service.getSecretAsync("test:missing");
    const absent = Object.assign(new Error("exit 3"), { code: 3 });
    (execFileMock.mock.calls[0]![3] as KeychainReadCallback)(absent, "", "");
    await expect(missing).resolves.toBeUndefined();

    const failed = service.getSecretAsync("test:failure");
    const failure = Object.assign(new Error("fixture-private-diagnostic"), { code: 2 });
    (execFileMock.mock.calls[1]![3] as KeychainReadCallback)(
      failure,
      "fixture-private-output",
      "fixture-private-error",
    );
    await expect(failed).rejects.toMatchObject({
      code: "SECRET_STORE_UNAVAILABLE",
      message: "Windows credential read failed.",
    });
    await expect(failed).rejects.not.toHaveProperty("cause");
  });

  it("keeps Windows reads and custody checks inside the selected desktop profile", () => {
    setPlatform("win32");
    const profile = `goatcitadel.desktop.${"a".repeat(64)}.11111111-2222-4333-8444-555555555555`;
    vi.stubEnv("GOATCITADEL_WINDOWS_PROFILE_RESOURCE", profile);
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 3, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "b".repeat(64), stderr: "" } as never);

    expect(service.getProviderApiKey("openai")).toBeUndefined();
    expect(service.getCredentialCustodyId()).toBe("b".repeat(64));
    for (const [, , options] of spawnSyncMock.mock.calls.slice(1)) {
      expect(options?.env?.GOATCITADEL_SECRET_SERVICE).toBe(profile);
    }
  });

  it("keeps the completed-write receipt with its value in the original keychain slot", () => {
    setPlatform("win32");
    const id = "11111111-2222-4333-8444-555555555555",
      secret = "  private-receipt-value  ";
    const account = `mcp:fixture:environment:receipt-v1:${id}`,
      service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok", stderr: "" } as never);
    service.setSecretForCustody(account, secret, "a".repeat(64), id);
    const [, args, options] = spawnSyncMock.mock.calls[1]!;
    expect(options?.input).toBe(encodeMcpCredentialReceipt(secret, id));
    expect(JSON.stringify(args)).not.toContain(secret);
    expect(JSON.stringify(options?.env)).not.toContain(secret);
    // The where/which availability probe is memoized, so only the credential read reaches spawnSync.
    spawnSyncMock.mockReturnValueOnce({
      status: 0,
      stdout: encodeMcpCredentialReceipt(secret, id),
      stderr: "",
    } as never);
    expect(service.getSecret(account)).toBe(secret);
    spawnSyncMock.mockClear();
    expect(() => service.setSecret(account, secret)).toThrow("staged custody writer");
    expect(() => service.deleteSecret(account)).toThrow("canonical retirement owner");
    expect(service.deleteSecretForCustody(account, "a".repeat(64))).toBe(false);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it.each([
    { stdout: "written", accepted: true },
    { stdout: "absent", accepted: false },
    { stdout: "mismatch", accepted: false },
  ])("accepts only a completed custody-bound write receipt: $stdout", ({ stdout, accepted }) => {
    setPlatform("win32");
    const id = "11111111-2222-4333-8444-555555555555",
      account = `mcp:fixture:access-token:receipt-v1:${id}`;
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout, stderr: "" } as never);
    expect(new SecretStoreService().hasCredentialWriteReceipt(account, "a".repeat(64), id)).toBe(accepted);
    expect(spawnSyncMock.mock.calls[1]?.[2]?.env).toEqual(
      expect.objectContaining({
        GOATCITADEL_SECRET_WRITE_ID: id,
        GOATCITADEL_SECRET_RECEIPT_ACTION: "inspect",
      }),
    );
  });

  it.each(["ok", "absent", "mismatch"])("checks the exact receipt when deleting a retired slot: %s", (stdout) => {
    setPlatform("win32");
    const id = "11111111-2222-4333-8444-555555555555",
      account = `mcp:fixture:access-token:receipt-v1:${id}`;
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout, stderr: "" } as never);
    expect(new SecretStoreService().deleteSecretForCustody(account, "a".repeat(64), id)).toBe(stdout !== "mismatch");
    expect(spawnSyncMock.mock.calls[1]?.[2]?.env).toEqual(
      expect.objectContaining({
        GOATCITADEL_SECRET_WRITE_ID: id,
        GOATCITADEL_SECRET_RECEIPT_ACTION: "remove",
      }),
    );
  });

  it("detects unavailable keychain errors and respects the explicit disable flag", () => {
    process.env.GOATCITADEL_DISABLE_SECRET_STORE = "yes";
    setPlatform("linux");

    const service = new SecretStoreService();

    expect(service.isAvailable()).toBe(false);
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(isSecretStoreUnavailableLikeError(new SecretStoreUnavailableError("secure keychain is unavailable"))).toBe(
      true,
    );
    expect(isSecretStoreUnavailableLikeError(new Error("Cannot find type PasswordVault"))).toBe(true);
    expect(isSecretStoreUnavailableLikeError("not an error")).toBe(false);
  });

  it("captures only an opaque Windows custodian and keeps bound writes out of argv and environment", () => {
    setPlatform("win32");
    const custodyId = "a".repeat(64),
      secret = "private-custody-value";
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: custodyId + "\n", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok\n", stderr: "" } as never);
    expect(service.getCredentialCustodyId()).toBe(custodyId);
    service.setSecretForCustody("mcp:fixture:environment:version", secret, custodyId);
    const [, args, options] = spawnSyncMock.mock.calls[2]!;
    expect(JSON.stringify(args)).not.toContain(secret);
    expect(JSON.stringify(options?.env)).not.toContain(secret);
    expect(options).toEqual(
      expect.objectContaining({
        input: secret,
        timeout: 10000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: expect.objectContaining({
          GOATCITADEL_SECRET_CUSTODY: custodyId,
          GOATCITADEL_SECRET_SERVICE: "goatcitadel",
        }),
      }),
    );
  });

  it.each(["win32", "linux", "darwin"] as const)(
    "refuses unowned cleanup without opening a keychain on %s",
    (platform) => {
      setPlatform(platform);
      const service = new SecretStoreService();
      expect(service.deleteSecretForCustody("mcp:fixture:environment:version", null)).toBe(false);
      if (platform !== "win32") {
        expect(service.getCredentialCustodyId()).toBeUndefined();
        expect(service.deleteSecretForCustody("mcp:fixture:environment:version", "a".repeat(64))).toBe(false);
      }
      expect(spawnSyncMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 0, stdout: "ok", expected: true },
    { status: 0, stdout: "absent", expected: true },
    { status: 4, stdout: "custody_mismatch", expected: false },
  ])("requires a custody-aware delete receipt: $stdout", ({ status, stdout, expected }) => {
    setPlatform("win32");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status, stdout, stderr: "" } as never);
    expect(new SecretStoreService().deleteSecretForCustody("mcp:fixture:access-token:version", "a".repeat(64))).toBe(
      expected,
    );
    expect(spawnSyncMock.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        timeout: 10000,
        maxBuffer: 64 * 1024,
        env: expect.objectContaining({ GOATCITADEL_SECRET_CUSTODY: "a".repeat(64) }),
      }),
    );
  });

  it.each([
    { status: 0, stdout: "" },
    { status: 4, stdout: "absent" },
    { status: 1, stdout: "" },
  ])("rejects an invalid custody deletion acknowledgement: $status / $stdout", (response) => {
    setPlatform("win32");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ ...response, stderr: "failed" } as never);
    expect(() =>
      new SecretStoreService().deleteSecretForCustody("mcp:fixture:environment:version", "a".repeat(64)),
    ).toThrow();
  });

  it("rejects an unacknowledged custody read or changed custody write", () => {
    setPlatform("win32");
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: "not-a-custodian", stderr: "" } as never);
    expect(() => service.getCredentialCustodyId()).toThrow("not acknowledged");
    const mismatch = { status: 4, stdout: "custody_mismatch", stderr: "" } as never;
    spawnSyncMock.mockReturnValueOnce(mismatch);
    expect(() =>
      service.setSecretForCustody("mcp:fixture:environment:version", "private-value", "a".repeat(64)),
    ).toThrow("custody changed");
    expect(spawnSyncMock).toHaveNthReturnedWith(3, mismatch);
    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      3,
      "powershell",
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({ GOATCITADEL_SECRET_CUSTODY: "a".repeat(64) }),
      }),
    );
  });

  it("validates provider/account inputs before calling the host keychain", () => {
    setPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
    const service = new SecretStoreService();

    expect(() => service.setProviderApiKey("   ", "secret")).toThrow("providerId is required");
    expect(() => service.setProviderApiKey("openai", "   ")).toThrow("apiKey must not be empty");
    expect(() => service.setSecret("   ", "secret")).toThrow("secret account is required");
    expect(() => service.setSecret("provider:openai", "   ")).toThrow("secret must not be empty");
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("reports unavailable hosts before persisting Linux secrets", () => {
    setPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 1, stdout: "", stderr: "" } as never);
    const service = new SecretStoreService();

    expect(() => service.setSecret("provider:openai", "sk-test")).toThrow(SecretStoreUnavailableError);
    expect(spawnSyncMock).toHaveBeenCalledWith("which", ["secret-tool"], {
      stdio: "ignore",
      windowsHide: true,
    });
  });

  it("stores, reads, and deletes Linux secrets through secret-tool", () => {
    setPlatform("linux");
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/1000");
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "sk-test", stderr: "" } as never)
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "" } as never);

    service.setProviderApiKey(" OpenAI ", "sk-test");
    expect(service.getProviderApiKey("openai")).toBe("sk-test");
    service.deleteProviderApiKey("openai");

    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      2,
      "secret-tool",
      ["store", "--label", "GoatCitadel Provider Secret", "service", "goatcitadel", "account", "provider:openai"],
      expect.objectContaining({ input: "sk-test" }),
    );
    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      3,
      "secret-tool",
      ["lookup", "service", "goatcitadel", "account", "provider:openai"],
      expect.any(Object),
    );
    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      4,
      "secret-tool",
      ["clear", "service", "goatcitadel", "account", "provider:openai"],
      expect.any(Object),
    );
    for (const [, , options] of spawnSyncMock.mock.calls.slice(1)) {
      expect(options?.env).toMatchObject({
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        XDG_RUNTIME_DIR: "/run/user/1000",
      });
    }
  });

  it("tells a confirmed miss from a failed lookup on every backend", async () => {
    const found = { status: 0, stdout: "", stderr: "" };
    const cases = [
      {
        platform: "linux",
        miss: { status: 1, stdout: "", stderr: "" },
        failure: { status: 1, stdout: "", stderr: "no bus" },
      },
      {
        platform: "darwin",
        miss: { status: 44, stdout: "", stderr: "" },
        failure: { status: 36, stdout: "", stderr: "locked" },
      },
    ] as const;
    for (const { platform, miss, failure } of cases) {
      setPlatform(platform);
      const service = new SecretStoreService();
      const lookup = (result: object) => {
        spawnSyncMock.mockReset();
        spawnSyncMock.mockImplementation((command) => (command === "which" ? found : { ...found, ...result }) as never);
        return service.lookupSecret("citadel:c1:vault_master_key");
      };
      await expect(lookup(miss)).resolves.toBeUndefined();
      await expect(lookup(failure)).rejects.toThrow();
      await expect(lookup({ status: 0, stdout: "" })).rejects.toThrow(/no value/u);
      await expect(lookup({ status: 0, stdout: "stored" })).resolves.toBe("stored");
    }

    setPlatform("win32");
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue(found as never);
    const service = new SecretStoreService();
    const lookup = (error: { code: number } | null, stdout: string) => {
      execFileMock.mockImplementationOnce((...args: unknown[]) => {
        (args.at(-1) as KeychainReadCallback)(error as ExecFileException | null, stdout, "");
        return {} as never;
      });
      return service.lookupSecret("citadel:c1:vault_master_key");
    };
    await expect(lookup({ code: 3 }, "")).resolves.toBeUndefined();
    await expect(lookup({ code: 1 }, "")).rejects.toThrow("Windows credential read failed.");
    await expect(lookup(null, "\r\n")).rejects.toThrow(/no value/u);
    await expect(lookup(null, "stored\r\n")).resolves.toBe("stored");
  });

  it("creates an entry only where there is none", async () => {
    await useOwnHome();
    setPlatform("linux");
    const service = new SecretStoreService();
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "taken", stderr: "" } as never);
    expect(() => service.createSecret("citadel:c1:vault_master_key", "new-value")).toThrow(/already exists/u);
    // A lookup that failed is no proof that the entry is free.
    spawnSyncMock.mockReturnValue({ status: 1, stdout: "", stderr: "Cannot autolaunch D-Bus" } as never);
    expect(() => service.createSecret("citadel:c1:vault_master_key", "new-value")).toThrow(/lookup failed/u);
    expect(spawnSyncMock.mock.calls.some(([, args]) => args?.includes("store"))).toBe(false);

    setPlatform("win32");
    spawnSyncMock.mockReset();
    const custodyId = "a".repeat(64);
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: custodyId, stderr: "" } as never)
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "occupied" } as never);
    expect(() => service.createSecret("citadel:c1:vault_master_key", "new-value")).toThrow(/custody/iu);
    expect(spawnSyncMock.mock.calls[2]![2]).toMatchObject({ input: "new-value" });
  });

  it("keeps other GoatCitadel processes out between finding no Linux entry and writing one", async () => {
    const home = await useOwnHome();
    setPlatform("linux");
    const steps: string[] = [];
    const anotherProcessIsKeptOut = () => {
      const other = new DatabaseSync(join(home, ".goatcitadel", "key-creation-lock.sqlite"), { timeout: 0 });
      try {
        other.exec("BEGIN IMMEDIATE");
        return false;
      } catch (error) {
        return (error as { errcode?: number }).errcode === 5;
      } finally {
        other.close();
      }
    };
    spawnSyncMock.mockImplementation((_command, args) => {
      const step = args?.[0] ?? "";
      if (step === "lookup" || step === "store")
        steps.push(`${step} ${anotherProcessIsKeptOut() ? "alone" : "shared"}`);
      return { status: step === "lookup" ? 1 : 0, stdout: "", stderr: "" } as never;
    });

    new SecretStoreService().createSecret("citadel:c1:vault_master_key", "new-value");

    expect(steps).toEqual(["lookup alone", "store alone"]);
    expect(anotherProcessIsKeptOut()).toBe(false);
  });

  it("returns empty status instead of leaking keychain backend failures", () => {
    setPlatform("darwin");
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 44, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 2, stdout: "", stderr: "denied" } as never);

    expect(service.status("anthropic")).toEqual({
      providerId: "anthropic",
      hasSecret: false,
      source: "none",
    });
    expect(service.status("google")).toEqual({
      providerId: "google",
      hasSecret: false,
      source: "none",
    });
  });

  it("uses Windows PasswordVault commands and treats missing credentials as absent", () => {
    setPlatform("win32");
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok\n", stderr: "" } as never)
      .mockReturnValueOnce({ status: 3, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok\n", stderr: "" } as never);

    service.setSecret("provider:moonshot", "sk-win");
    expect(service.getSecret("provider:moonshot")).toBeUndefined();
    service.deleteSecret("provider:moonshot");

    expect(spawnSyncMock).toHaveBeenNthCalledWith(1, "where", ["powershell"], {
      stdio: "ignore",
      windowsHide: true,
    });
    expect(spawnSyncMock).toHaveBeenNthCalledWith(
      2,
      "powershell",
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]),
      expect.objectContaining({
        env: expect.objectContaining({
          GOATCITADEL_SECRET_SERVICE: "goatcitadel",
          GOATCITADEL_SECRET_ACCOUNT: "provider:moonshot",
        }),
        input: "sk-win",
      }),
    );
    const windowsWriteOptions = spawnSyncMock.mock.calls[1]?.[2] as { env?: Record<string, string>; input?: string };
    expect(windowsWriteOptions.env).not.toHaveProperty("GOATCITADEL_SECRET_VALUE");
    for (const call of spawnSyncMock.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ windowsHide: true }));
    }
  });

  it.each([
    ["win32", "  fixture value \n", "\r\n"],
    ["darwin", "  fixture value  ", "\n"],
    ["linux", "  fixture value \n", ""],
  ] as const)("preserves non-receipt credential whitespace on %s", (platform, secret, terminator) => {
    setPlatform(platform);
    const service = new SecretStoreService();
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok\n" } as never)
      .mockReturnValueOnce({ status: 0, stdout: secret + terminator } as never);
    service.setSecret("provider:fixture", secret);
    const [, args, options] = spawnSyncMock.mock.calls[1]!;
    if (platform === "darwin") expect(args).toContain(secret);
    else expect(options).toMatchObject({ input: secret });
    expect(service.getSecret("provider:fixture")).toBe(secret);
  });

  it.each([
    { status: 1, stdout: "", stderr: "Windows credential write failed." },
    { status: 0, stdout: "", stderr: "" },
  ])("rejects a failed or unacknowledged Windows write", (result) => {
    setPlatform("win32");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never).mockReturnValueOnce(result as never);
    expect(() => new SecretStoreService().setSecret("provider:fixture", "synthetic")).toThrow(
      /write (failed|was not acknowledged)/u,
    );
    expect((spawnSyncMock.mock.calls[1]?.[1] as string[]).at(-1)).toContain("$ErrorActionPreference = 'Stop'");
  });

  it.runIf(originalPlatform?.value === "win32")(
    "round-trips Unicode through the Windows write helper's stdin reader",
    async () => {
      spawnSyncMock
        .mockReturnValueOnce({ status: 0 } as never)
        .mockReturnValueOnce({ status: 0, stdout: "ok" } as never);
      const fixture = "caf\u00e9-\u5bc6\u78bc-\ud83d\udd11";
      new SecretStoreService().setSecret("provider:fixture", fixture);
      const [, args, options] = spawnSyncMock.mock.calls[1]!;
      const lines = (args as string[])
        .at(-1)!
        .split("\n")
        .filter((line) => line.includes("$secretInput"));
      expect(lines).toHaveLength(2);
      expect(options).toMatchObject({ windowsHide: true, input: fixture, timeout: 10_000, maxBuffer: 64 * 1024 });
      const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const root = await mkdtemp(join(tmpdir(), "goatcitadel-stdin-"));
      try {
        // Execute only the two production reader lines, never the vault operation. Use the real
        // helper's restricted environment and timeout, with task-owned working and temp directories.
        const script = [
          "$ErrorActionPreference = 'Stop'",
          "[Console]::Error.WriteLine('stdin-ready')",
          ...lines,
          "[Console]::Error.WriteLine('stdin-read')",
          "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($secretValue))",
        ].join("\n");
        const started = performance.now();
        const result = actual.spawnSync(
          "powershell",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
          {
            ...options,
            cwd: root,
            env: { ...options?.env, TEMP: root, TMP: root },
            encoding: "utf8",
          },
        );
        const markers = result.stderr ?? "";
        const phase = markers.includes("stdin-read")
          ? "encode/exit"
          : markers.includes("stdin-ready")
            ? "read"
            : "startup";
        const diagnostic = JSON.stringify({
          phase,
          elapsedMs: Math.round(performance.now() - started),
          status: result.status,
          signal: result.signal,
          code: (result.error as NodeJS.ErrnoException | undefined)?.code,
        });
        expect(result.error === undefined, diagnostic).toBe(true);
        expect(result.status, diagnostic).toBe(0);
        expect(phase, diagnostic).toBe("encode/exit");
        expect(Buffer.from(result.stdout.trim(), "base64").toString("utf8")).toBe(fixture);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["absent", "ok"])("accepts only explicit Windows credential deletion receipts: %s", (receipt) => {
    setPlatform("win32");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: receipt, stderr: "" } as never);
    expect(() => new SecretStoreService().deleteSecret("mcp:fixture:access-token")).not.toThrow();
    expect(spawnSyncMock.mock.calls[1]?.[2]).toMatchObject({ windowsHide: true, timeout: 10000, maxBuffer: 64 * 1024 });
  });

  it.each([
    { status: 0, stdout: "", stderr: "" },
    { status: 0, stdout: "credential_not_found", stderr: "" },
    { status: 1, stdout: "", stderr: "Windows credential deletion failed." },
  ])("rejects unavailable or unacknowledged Windows deletion: %j", (result) => {
    setPlatform("win32");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce(result as never);
    expect(() => new SecretStoreService().deleteSecret("mcp:fixture:access-token")).toThrow();
  });

  it("surfaces command stderr when the keychain command exits unexpectedly", () => {
    setPlatform("darwin");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "security denied" } as never);
    const service = new SecretStoreService();

    expect(() => service.setSecret("provider:anthropic", "sk-test")).toThrow("security failed: security denied");
  });

  it("marks only keychain adapters with argv-and-env-free writes as safe for Chat custody", () => {
    const service = new SecretStoreService();

    setPlatform("win32");
    expect(service.isWriteCustodySafe()).toBe(true);
    setPlatform("linux");
    expect(service.isWriteCustodySafe()).toBe(true);
    setPlatform("darwin");
    expect(service.isWriteCustodySafe()).toBe(false);
  });

  it("redacts the secret from a macOS keychain-write error that echoes it", () => {
    setPlatform("darwin");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" } as never)
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "add-generic-password failed for -w sk-leak-me" } as never);
    const service = new SecretStoreService();

    let thrown: Error | undefined;
    try {
      service.setSecret("provider:anthropic", "sk-leak-me");
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown?.message).not.toContain("sk-leak-me");
    expect(thrown?.message).toContain("[redacted]");
    expect(thrown).not.toHaveProperty("cause");
  });
});

describe("runCommand env allowlist", () => {
  it.each([
    { status: null, error: new Error("helper command not found") },
    { status: null, signal: "SIGTERM" },
  ])("distinguishes helper execution failure from an allowed exit code", (result) => {
    spawnSyncMock.mockReturnValueOnce(result as never);
    expect(() => runCommand("secret-tool", [], undefined, { allowExitCodes: [1] })).toThrow(
      "failed to run to completion",
    );
  });

  it("does not leak unrelated process.env secrets into keychain-helper subprocesses", () => {
    const hadPath = process.env.PATH !== undefined;
    process.env.UNRELATED_FAKE_SECRET = "sk-should-not-leak";
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: "ok",
      stderr: "",
      pid: 1,
      output: [],
      signal: null,
    } as never);

    try {
      runCommand("noop", [], { GOATCITADEL_SECRET_VALUE: "x" });

      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
      const env = (spawnSyncMock.mock.calls[0]?.[2] as { env?: Record<string, string> }).env;
      expect(env).toBeDefined();
      // The parent process.env (which carries provider API keys, auth/mesh tokens,
      // etc.) must NOT be spread into the keychain-helper child process.
      expect(env).not.toHaveProperty("UNRELATED_FAKE_SECRET");
      expect(spawnSyncMock.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ windowsHide: true }));
      // The explicit per-call override (service/account/value) must still pass through.
      expect(env?.GOATCITADEL_SECRET_VALUE).toBe("x");
      // A genuinely-needed locator var must survive the allowlist when present on the host.
      if (hadPath) {
        expect(env?.PATH).toBe(process.env.PATH);
      }
    } finally {
      delete process.env.UNRELATED_FAKE_SECRET;
    }
  });
});

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });
}

describe("SecretStoreService availability and Windows timeouts", () => {
  it("probes where/which once per process, not on every call", () => {
    setPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
    const service = new SecretStoreService();
    expect(service.isAvailable()).toBe(true);
    expect(service.isAvailable()).toBe(true);
    expect(spawnSyncMock.mock.calls.filter(([command]) => command === "which")).toHaveLength(1);
  });

  it("bounds the legacy Windows get and set with the 10 s helper timeout", () => {
    setPlatform("win32");
    spawnSyncMock
      .mockReturnValueOnce({ status: 0 } as never)
      .mockReturnValueOnce({ status: 0, stdout: "ok\n", stderr: "" } as never)
      .mockReturnValueOnce({ status: 0, stdout: "value\n", stderr: "" } as never);
    const service = new SecretStoreService();
    service.setSecret("provider:openai", "sk");
    service.getSecret("provider:openai");
    expect(spawnSyncMock.mock.calls[1]?.[2]).toMatchObject({ timeout: 10000 });
    expect(spawnSyncMock.mock.calls[2]?.[2]).toMatchObject({ timeout: 10000 });
  });
});
