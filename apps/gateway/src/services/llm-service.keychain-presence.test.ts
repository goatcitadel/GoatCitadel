import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmConfigFile } from "@goatcitadel/contracts";
import type { SecretStoreService } from "@goatcitadel/gateway-core";
import { LlmService } from "./llm-service.js";

// The provider list reads the keychain only for the active provider. These tests pin that a
// keychain-backed key for any other provider still shows as configured, without re-reading
// the keychain on every list.

function fakeKeychain(initial: Record<string, string> = {}, available = true) {
  const keys = new Map(Object.entries(initial));
  const reads = vi.fn((providerId: string) => keys.get(providerId));
  const store = {
    isAvailable: () => available,
    setProviderApiKey: (providerId: string, value: string) => void keys.set(providerId, value),
    getProviderApiKey: reads,
    deleteProviderApiKey: (providerId: string) => void keys.delete(providerId),
    setSecret: () => undefined,
    getSecret: () => undefined,
    deleteSecret: () => undefined,
    status: (providerId: string) => ({ providerId, hasSecret: keys.has(providerId), source: "none" }),
  } as unknown as SecretStoreService;
  return { store, reads };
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

// The operator-facing settings view (Settings, the Chat model picker).
function listed(service: LlmService, providerId: string) {
  return service
    .getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true, includeKnownKeychainPresence: true })
    .providers.find((provider) => provider.providerId === providerId);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("keychain presence in the provider list", () => {
  it("shows a stored key for a provider that is not the active one", () => {
    const { store } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")).toMatchObject({
      hasApiKey: true,
      apiKeySource: "keychain",
      hasKeychainSecret: true,
    });
  });

  it("reads each provider's keychain entry once, not on every list", () => {
    const { store, reads } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    // The active provider keeps its own live read; only reads of the other provider are counted.
    const otherReads = () => reads.mock.calls.filter(([providerId]) => providerId === "other").length;
    listed(service, "other");
    expect(otherReads()).toBe(1);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    listed(service, "other");
    listed(service, "other");
    expect(otherReads()).toBe(1);
    expect(listed(service, "other")?.hasApiKey).toBe(true);
  });

  it("follows a key saved and then removed through the Gateway", () => {
    const { store } = fakeKeychain();
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")?.hasApiKey).toBe(false);
    service.setProviderApiKey("other", "new-key");
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 5 * 60_000); // past the 60 s status cache
    expect(listed(service, "other")?.hasApiKey).toBe(true);
    service.deleteProviderApiKey("other");
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(listed(service, "other")?.hasApiKey).toBe(false);
  });

  it("shows a key saved through a provider connection plan, so its readiness check passes", () => {
    const { store } = fakeKeychain();
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")?.hasApiKey).toBe(false);
    // The secret generation owner writes the keychain itself, replaces the runtime config,
    // then reads the provider's status fresh.
    store.setProviderApiKey("other", "saved");
    service.replaceRuntimeConfig(config);
    service.getProviderSecretStatus("other", { useCache: false });
    expect(listed(service, "other")?.hasApiKey).toBe(true);
  });

  it("forgets a key that a rolled-back save removed from the keychain", () => {
    const { store } = fakeKeychain({ other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")?.hasApiKey).toBe(true);
    // Compensation restores the keychain directly, then restores the previous config.
    store.deleteProviderApiKey("other");
    service.replaceRuntimeConfig(config);
    expect(listed(service, "other")?.hasApiKey).toBe(false);
  });

  it("adds no keychain reads to boot, prewarm and runtime listings, which do not opt in", () => {
    const { store, reads } = fakeKeychain({ active: "a", other: "stored" });
    const service = new LlmService(config, {}, { secretStore: store });
    const runtime = service.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true });
    expect(reads.mock.calls.map(([providerId]) => providerId)).toEqual(["active"]);
    expect(runtime.providers.find((provider) => provider.providerId === "other")?.hasApiKey).toBe(false);
  });

  it("does not touch an unavailable keychain", () => {
    const { store, reads } = fakeKeychain({}, false);
    const service = new LlmService(config, {}, { secretStore: store });
    expect(listed(service, "other")?.hasApiKey).toBe(false);
    expect(reads.mock.calls.filter(([providerId]) => providerId === "other")).toEqual([]);
  });
});
