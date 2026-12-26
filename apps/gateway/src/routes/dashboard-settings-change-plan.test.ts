import { describe, expect, it } from "vitest";
import {
  PUBLIC_WEB_ADDRESS_HAS_EXTRA,
  PUBLIC_WEB_ADDRESS_NOT_HTTPS,
  PUBLIC_WEB_ADDRESS_NOT_PUBLIC,
  PUBLIC_WEB_ADDRESS_NOT_URL,
  PUBLIC_WEB_ADDRESS_TOO_LONG,
  CHANGE_PLAN_RUNTIME_FEATURE_FLAGS,
  DEFAULT_MEMORY_EMBEDDING_MODEL_ID,
  ValidationError,
} from "@goatcitadel/contracts";
import { assertGovernedOnlySettingsReachPlan, settingsChangePlanRequest } from "./dashboard-settings-change-plan.js";
import { updateSettingsSchema } from "./dashboard.js";

describe("settingsChangePlanRequest public web address", () => {
  it("maps a save to its own governed operation with the address tidied", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: "https://Example.com/" })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "public_web_address_configuration", config: { publicWebAddress: "https://example.com" } },
    });
    expect(
      settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: "  https://goat.example.com:8443/a/ " }),
    ).toEqual({
      kind: "runtime_configuration",
      change: {
        operation: "public_web_address_configuration",
        config: { publicWebAddress: "https://goat.example.com:8443/a" },
      },
    });
  });

  it("maps null to a clear", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: null })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "public_web_address_configuration", config: { publicWebAddress: null } },
    });
  });

  it.each([
    ["example.com", PUBLIC_WEB_ADDRESS_NOT_URL],
    ["http://example.com", PUBLIC_WEB_ADDRESS_NOT_HTTPS],
    ["https://example.com/#x", PUBLIC_WEB_ADDRESS_HAS_EXTRA],
    ["https://192.168.1.5", PUBLIC_WEB_ADDRESS_NOT_PUBLIC],
    ["https://" + "a".repeat(200) + ".com", PUBLIC_WEB_ADDRESS_TOO_LONG],
  ])("refuses %s with its sentence, as a 400 the route sends", (address, sentence) => {
    let error: unknown;
    try {
      settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: address });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toBe(sentence);
    expect((error as ValidationError).httpStatus).toBe(400);
  });

  it("refuses the address together with another settings key, as every two-key save is refused", () => {
    expect(
      settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: "https://example.com", budgetMode: "saver" }),
    ).toBeNull();
    expect(
      settingsChangePlanRequest({
        expectedRevision: 7,
        publicWebAddress: null,
        web: { firecrawl: { enabled: true } },
      }),
    ).toBeNull();
  });

  it("makes no plan when the key is present with nothing in it", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, publicWebAddress: undefined })).toBeNull();
  });
});

describe("settingsChangePlanRequest browser errand approval conversation", () => {
  const plan = (approvalSessionId: string | null) => ({
    kind: "runtime_configuration",
    change: { operation: "browser_errand_approval_conversation", config: { approvalSessionId } },
  });

  it("maps a pick to its own governed operation, trimmed", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, browserErrandApprovalSessionId: " session-dm " })).toEqual(
      plan("session-dm"),
    );
  });

  it("maps null and an empty pick to a clear", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, browserErrandApprovalSessionId: null })).toEqual(
      plan(null),
    );
    expect(settingsChangePlanRequest({ expectedRevision: 7, browserErrandApprovalSessionId: "  " })).toEqual(
      plan(null),
    );
  });

  it("refuses an id no session could have with the one sentence", () => {
    expect(() =>
      settingsChangePlanRequest({ expectedRevision: 7, browserErrandApprovalSessionId: "bad\u0000id" }),
    ).toThrow("Pick one of your own private conversations.");
  });
});

describe("settingsChangePlanRequest memory search embeddings", () => {
  it("maps embeddings alone to the operator-only embeddings operation", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, memory: { embeddings: { provider: "local" } } })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "memory_embeddings_configuration", config: { provider: "local" } },
    });
  });

  it("never mixes embeddings with other memory fields, and keeps the memory group as before", () => {
    expect(
      settingsChangePlanRequest({ expectedRevision: 7, memory: { enabled: true, embeddings: { provider: "off" } } }),
    ).toBeNull();
    expect(settingsChangePlanRequest({ expectedRevision: 7, memory: { enabled: true } })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "memory_configuration", config: { enabled: true } },
    });
  });
});

describe("settingsChangePlanRequest feature switches", () => {
  it("features patch with two flags makes one feature_flags plan", () => {
    expect(
      settingsChangePlanRequest({
        expectedRevision: 3,
        features: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      }),
    ).toEqual({
      kind: "runtime_configuration",
      change: {
        operation: "feature_flags",
        flags: { voiceTalkLoopV1Enabled: false, desktopErrandsV1Enabled: true },
      },
    });
  });

  it.each([
    [{ provider: "local", model: DEFAULT_MEMORY_EMBEDDING_MODEL_ID }, "local"],
    [{ provider: "off" }, "off"],
  ] as const)("features plus first run's memory search choice %j make one plan", (embeddings, memorySearch) => {
    expect(
      settingsChangePlanRequest({
        expectedRevision: 3,
        features: { voiceTalkLoopV1Enabled: false },
        memory: { embeddings },
      }),
    ).toEqual({
      kind: "runtime_configuration",
      change: { operation: "feature_flags", flags: { voiceTalkLoopV1Enabled: false }, memorySearch },
    });
  });

  it.each([
    [
      "a remote service",
      { embeddings: { provider: "remote", url: "https://e.example/v1/embeddings", remoteOptIn: true } },
    ],
    ["another local model", { embeddings: { provider: "local", model: "bge-small-en-v1.5-q8_0" } }],
    [
      "an address",
      { embeddings: { provider: "local", model: DEFAULT_MEMORY_EMBEDDING_MODEL_ID, url: "http://127.0.0.1:1" } },
    ],
    ["another memory setting", { enabled: true, embeddings: { provider: "off" } }],
    ["no embeddings", { enabled: true }],
  ] as const)("features plus %s make no plan, so the save is refused", (_name, memory) => {
    const input = { expectedRevision: 3, features: { voiceTalkLoopV1Enabled: false }, memory };
    expect(settingsChangePlanRequest(input)).toBeNull();
    if ("embeddings" in memory)
      expect(() => assertGovernedOnlySettingsReachPlan(input, null, true)).toThrow(/Change Plan/);
  });

  it("features patch with one flag still makes feature_flag", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 3, features: { canvasWidgetsV1Enabled: false } })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "feature_flag", flag: "canvasWidgetsV1Enabled", enabled: false },
    });
  });

  it("features patch with an unknown flag makes no plan", () => {
    expect(
      settingsChangePlanRequest({
        expectedRevision: 3,
        features: { voiceTalkLoopV1Enabled: false, notAFeature: true },
      }),
    ).toBeNull();
  });

  it("features patch with 17 flags makes no plan", () => {
    const features = Object.fromEntries(CHANGE_PLAN_RUNTIME_FEATURE_FLAGS.slice(0, 17).map((flag) => [flag, true]));
    expect(settingsChangePlanRequest({ expectedRevision: 3, features })).toBeNull();
  });
});

describe("Chat reply limits", () => {
  const chatReplyLimits = { maxMinutes: 45, maxToolCalls: null };
  it("become one governed operation", () => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, chatReplyLimits })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "chat_reply_limits", ...chatReplyLimits },
    });
  });

  it("are never written without a plan", () => {
    expect(() => assertGovernedOnlySettingsReachPlan({ expectedRevision: 7, chatReplyLimits }, null, true)).toThrow(
      /Settings Change Plan/u,
    );
  });

  it.each([0, -1, 1.5, "10", undefined, Number.POSITIVE_INFINITY])("refuse %s at the route", (maxMinutes) => {
    const parse = (limits: object) =>
      updateSettingsSchema.safeParse({ expectedRevision: 7, chatReplyLimits: limits }).success;
    expect(parse({ maxMinutes, maxToolCalls: null })).toBe(false);
    expect(parse({ maxMinutes: null, maxToolCalls: maxMinutes })).toBe(false);
    expect(parse({ maxMinutes: 100_000, maxToolCalls: 1 })).toBe(true);
  });
});

describe("daily spending limit", () => {
  it.each([12.5, 0, null])("maps %s to its own governed operation", (dailyUsdLimit) => {
    expect(settingsChangePlanRequest({ expectedRevision: 7, dailyUsdLimit })).toEqual({
      kind: "runtime_configuration",
      change: { operation: "daily_spending_limit", limitUsd: dailyUsdLimit },
    });
  });

  it("is never written without a plan", () => {
    expect(() => assertGovernedOnlySettingsReachPlan({ expectedRevision: 7, dailyUsdLimit: null }, null, true)).toThrow(
      /Settings Change Plan/u,
    );
  });

  it.each([-1, Number.POSITIVE_INFINITY, "10"])("refuses %s at the route", (dailyUsdLimit) => {
    expect(updateSettingsSchema.safeParse({ expectedRevision: 7, dailyUsdLimit }).success).toBe(false);
  });
});
