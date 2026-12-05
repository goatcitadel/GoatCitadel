import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmConfigFile } from "@goatcitadel/contracts";
import type { SecretStoreService } from "@goatcitadel/gateway-core";
import { LlmService } from "./llm-service.js";
import { SecretStoreReadWouldBlockError } from "./secret-store-service.js";

// The provider list reads the keychain only for the active provider. These tests pin that a
// keychain-backed key for any other provider still shows as configured, read off the event
// loop once rather than synchronously on every list.

function fakeKeychain(initial: Record<string, string> = {}, available = true, offThread = true) {
  const keys = new Map(Object.entries(initial));
  const availability = { available };
  const reads = vi.fn((providerId: string) => keys.get(providerId));
  const asyncReads = vi.fn(async (providerId: string, options?: { offThreadOnly?: boolean }) => {
    if (!offThread && options?.offThreadOnly) throw new SecretStoreReadWouldBlockError();
    return keys.get(providerId);
  });
  const store = {
    isAvailable: () => availability.available,
    setProviderApiKey: (providerId: string, value: string) => void keys.set(providerId, value),
    getProviderApiKey: reads,
    getProviderApiKeyAsync: asyncReads,
    deleteProviderApiKey: (providerId: string) => void keys.delete(providerId),
    setSecret: () => undefined,
    getSecret: () => undefined,
    deleteSecret: () => undefined,
    status: (providerId: string) => ({ providerId, hasSecret: keys.has(providerId), source: "none" }),
  } as unknown as SecretStoreService;
  return { store, reads, asyncReads, availability };
}

const config: LlmConfigFile = {
  activeProviderId: "active",
  providers: [
    {
      providerId: "active",
      label: "Active",
      baseUrl: "https://active.example.test/v1",
      apiStyle: "openai-chat-completions",
      defaultModel: "a",
    },
    {
      providerId: "other",
      label: "Other",
      baseUrl: "https://other.example.test/v1",
      apiStyle: "anthropic-messages",
      defaultModel: "b",
    },
  ],
};

const otherCalls = (mock: { mock: { calls: Array<readonly unknown[]> } }) =>
  mock.mock.calls.filter(([providerId]) => providerId === "other").length;

// The operator-facing settings view (Settings, the Chat model picker), after its bounded wait.
async function settled(service: LlmService, providerId: string) {
  await service.ensureKnownKeychainPresence();
  return listed(service, providerId);
}

function listed(service: LlmService, providerId: string) {
  return service
    .getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true, includeKnownKeychainPresence: true })
    .providers.find((provider) => provider.providerId === providerId);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("keychain presence in the provider list", () => {
  it("shows a stored key for a provider that is not the active one", async () => {
    const { store } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    expect(await settled(service, "other")).toMatchObject({
      hasApiKey: true,
      apiKeySource: "keychain",
      hasKeychainSecret: true,
    });
  });

  it("reads each provider's keychain entry once, off the event loop, not on every list", async () => {
    const { store, reads, asyncReads } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    // The active provider keeps its own live read; only reads of the other provider are counted.
    await settled(service, "other");
    expect(otherCalls(asyncReads)).toBe(1);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    listed(service, "other");
    await settled(service, "other");
    expect(otherCalls(asyncReads)).toBe(1);
    expect(listed(service, "other")?.hasApiKey).toBe(true);
    expect(otherCalls(reads)).toBe(0);
  });

  it("never blocks a listing on the keychain: it shows what is known and reads in the background", async () => {
    const { store, reads, asyncReads } = fakeKeychain({ other: "stored" });
    let release!: () => void;
    asyncReads.mockImplementation(
      (providerId: string) =>
        new Promise((resolve) => (release = () => resolve(providerId === "other" ? "stored" : undefined))),
    );
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")?.hasApiKey).toBe(false);
    expect(otherCalls(reads)).toBe(0);
    release();
    expect(await settled(service, "other")).toMatchObject({ hasApiKey: true });
  });

  it("stops waiting for a slow keychain after its bound, while the read carries on", async () => {
    const { store, asyncReads } = fakeKeychain({ other: "stored" });
    asyncReads.mockImplementation(() => new Promise(() => undefined));
    const service = new LlmService(config, {}, { secretStore: store });
    await service.ensureKnownKeychainPresence(5);
    expect(listed(service, "other")?.hasApiKey).toBe(false);
  });

  it("never reads other providers synchronously where the keychain has no off-thread read (macOS, Linux)", async () => {
    const { store, reads, asyncReads } = fakeKeychain({ other: "stored" }, true, false);
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    expect(asyncReads).toHaveBeenCalledWith("other", { offThreadOnly: true });
    expect(otherCalls(reads)).toBe(0);
  });

  it("retries after the keychain was unavailable, once its back-off has passed", async () => {
    const { store, availability } = fakeKeychain({ other: "stored" }, false);
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    availability.available = true;
    expect((await settled(service, "other"))?.hasApiKey).toBe(false); // still backing off
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await settled(service, "other"))?.hasApiKey).toBe(true);
  });

  it("retries a provider whose keychain read failed", async () => {
    const { store, asyncReads } = fakeKeychain({ other: "stored" });
    let failed = false;
    asyncReads.mockImplementation(async (providerId: string) => {
      if (providerId === "other" && !failed) {
        failed = true;
        throw new Error("keychain busy");
      }
      return providerId === "other" ? "stored" : undefined;
    });
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await settled(service, "other"))?.hasApiKey).toBe(true);
    expect(otherCalls(asyncReads)).toBe(2);
  });

  it("follows a key saved and then removed through the Gateway", async () => {
    const { store } = fakeKeychain();
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    service.setProviderApiKey("other", "new-key");
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 5 * 60_000); // past the 60 s status cache
    expect(listed(service, "other")?.hasApiKey).toBe(true);
    service.deleteProviderApiKey("other");
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(listed(service, "other")?.hasApiKey).toBe(false);
  });

  it("shows a key saved through a provider connection plan, so its readiness check passes", async () => {
    const { store } = fakeKeychain();
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    // The secret generation owner writes the keychain itself, replaces the runtime config,
    // then reads the provider's status fresh.
    store.setProviderApiKey("other", "saved");
    service.replaceRuntimeConfig(config);
    service.getProviderSecretStatus("other", { useCache: false });
    expect(listed(service, "other")?.hasApiKey).toBe(true);
  });

  it("forgets a key that a rolled-back save removed from the keychain", async () => {
    const { store } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(true);
    // Compensation restores the keychain directly, then restores the previous config.
    store.deleteProviderApiKey("other");
    service.replaceRuntimeConfig(config);
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
  });

  it("adds no keychain reads to boot, prewarm and runtime listings, which do not opt in", async () => {
    const { store, reads, asyncReads } = fakeKeychain({ active: "a", other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    const runtime = service.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true });
    await Promise.resolve();
    expect(reads.mock.calls.map(([providerId]) => providerId)).toEqual(["active"]);
    expect(asyncReads).not.toHaveBeenCalled();
    expect(runtime.providers.find((provider) => provider.providerId === "other")?.hasApiKey).toBe(false);
  });

  it("does not touch an unavailable keychain", async () => {
    const { store, reads, asyncReads } = fakeKeychain({}, false);
    const service = new LlmService(config, {}, { secretStore: store });
    expect((await settled(service, "other"))?.hasApiKey).toBe(false);
    expect(otherCalls(reads) + otherCalls(asyncReads)).toBe(0);
  });
});
