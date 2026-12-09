import { describe, expect, it, vi } from "vitest";
import type { CommsSendResult } from "@goatcitadel/contracts";
import {
  ChannelDeliveryRuntimeService,
  type ChannelDeliveryRuntimeRepository,
} from "./channel-delivery-runtime-service.js";
import { buildChannelDeliveryPayload } from "./gateway/channel-delivery-helpers.js";

function createRepository(): ChannelDeliveryRuntimeRepository & { markFailed: ReturnType<typeof vi.fn> } {
  const created: CommsSendResult[] = [];
  return {
    createQueued(input, now = "2026-05-05T00:00:00.000Z") {
      const record: CommsSendResult = {
        deliveryId: `delivery-${created.length + 1}`,
        status: "queued",
        channelKey: input.channelKey,
        target: input.target,
        createdAt: now,
        updatedAt: now,
      };
      created.push(record);
      return record;
    },
    markAttempt: vi.fn(),
    markRetrying: vi.fn(),
    markSent: vi.fn(),
    markFailed: vi.fn(),
  };
}

/** A text reply and the voice note that must follow it, queued in that order. */
async function queueTextThenVoice(service: ChannelDeliveryRuntimeService) {
  await service.enqueue({
    connectionId: "conn-1",
    channelKey: "telegram",
    target: "chat-1",
    payload: { message: "Pasta tonight." },
    idempotencyKey: "reply-1",
    baseBackoffMs: 1_000,
    maxAttempts: 2,
  });
  return await service.enqueue({
    connectionId: "conn-1",
    channelKey: "telegram",
    target: "chat-1",
    payload: { message: "", afterIdempotencyKey: "reply-1" },
    idempotencyKey: "reply-1:voice",
  });
}

describe("a delivery that must follow another", () => {
  it("waits while the earlier delivery retries and goes once it is sent", async () => {
    let now = new Date("2026-05-05T00:00:00.000Z");
    const sent: string[] = [];
    const send = vi.fn(async (input: { payload: Record<string, unknown> }) => {
      const message = String(input.payload.message);
      if (message && send.mock.calls.length === 1) throw new Error("telegram.send failed (503)");
      sent.push(message || "voice");
      return { providerMessageId: `provider-${sent.length}` };
    });
    const service = new ChannelDeliveryRuntimeService({ repository: createRepository(), send, now: () => now });
    const voice = await queueTextThenVoice(service);

    await service.drainDue();
    expect(sent).toEqual([]);

    now = new Date("2026-05-05T00:00:01.000Z");
    const second = await service.drainDue();
    expect(sent).toEqual(["Pasta tonight.", "voice"]);
    expect(second.find((record) => record.deliveryId === voice.deliveryId)).toMatchObject({ status: "sent" });
  });

  it("is dropped when the earlier delivery fails for good", async () => {
    const repository = createRepository();
    const send = vi.fn(async (input: { payload: Record<string, unknown> }) => {
      if (input.payload.message) throw Object.assign(new Error("chat not found"), { deliveryStatus: "blocked" });
      return { providerMessageId: "voice-1" };
    });
    const service = new ChannelDeliveryRuntimeService({
      repository,
      send,
      now: () => new Date("2026-05-05T00:00:00.000Z"),
    });
    const voice = await queueTextThenVoice(service);

    const results = await service.drainDue();
    expect(send).toHaveBeenCalledTimes(1);
    expect(results.find((record) => record.deliveryId === voice.deliveryId)).toMatchObject({ status: "failed" });
    expect(repository.markFailed).toHaveBeenCalledWith(
      voice.deliveryId,
      expect.stringContaining("text reply was not delivered"),
      expect.anything(),
      expect.anything(),
      undefined,
    );
  });

  it("waits for an earlier delivery known only from storage, as after a restart", async () => {
    const lookup = { status: "queued" as CommsSendResult["status"], deliveryStatus: "retrying" as const };
    const repository = {
      ...createRepository(),
      findByIdempotencyKey: vi.fn(async (key: string) =>
        key === "reply-1"
          ? {
              deliveryId: "old-text",
              channelKey: "telegram",
              target: "chat-1",
              createdAt: "",
              updatedAt: "",
              ...lookup,
            }
          : undefined,
      ),
    };
    const send = vi.fn(async () => ({ providerMessageId: "voice-1" }));
    const service = new ChannelDeliveryRuntimeService({
      repository,
      send,
      now: () => new Date("2026-05-05T00:00:00.000Z"),
    });
    await service.enqueue({
      connectionId: "conn-1",
      channelKey: "telegram",
      target: "chat-1",
      payload: { message: "", afterIdempotencyKey: "reply-1" },
      idempotencyKey: "reply-1:voice",
    });
    await service.drainDue();
    expect(send).not.toHaveBeenCalled();
    lookup.status = "sent";
    await service.drainDue();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("goes at once when the earlier delivery is unknown", async () => {
    const send = vi.fn(async () => ({ providerMessageId: "voice-1" }));
    const service = new ChannelDeliveryRuntimeService({
      repository: createRepository(),
      send,
      now: () => new Date("2026-05-05T00:00:00.000Z"),
    });
    await service.enqueue({
      connectionId: "conn-1",
      channelKey: "telegram",
      target: "chat-1",
      payload: { message: "", afterIdempotencyKey: "pruned-reply" },
    });
    await service.drainDue();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the queued payload", () => {
  it("records the delivery it must follow only when one is named", () => {
    const input = { connectionId: "conn-1", target: "chat-1", message: "" };
    expect(buildChannelDeliveryPayload(input, "telegram", undefined, "reply-1")).toMatchObject({
      afterIdempotencyKey: "reply-1",
    });
    expect(buildChannelDeliveryPayload(input, "telegram")).not.toHaveProperty("afterIdempotencyKey");
  });
});
