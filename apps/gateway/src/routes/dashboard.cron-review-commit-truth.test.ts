import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConflictError, ServiceUnavailableError } from "@goatcitadel/contracts";
import { buildAppWithRequestKeys } from "./commit-truth.test-support.js";
import { dashboardRoutes } from "./dashboard.js";

type Handler = (itemId: string, actorId: string) => Promise<unknown>;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});

/** Sends the same request, key included, as a client does that got no answer. */
async function setUp(action: "retry" | "dismiss", handler: Handler, onAnswer?: () => void) {
  const services = { cron: { [`${action}CronReviewQueueItem`]: handler } };
  app = await buildAppWithRequestKeys(dashboardRoutes, services, onAnswer);
  return async () => {
    const { statusCode, body } = await app!.inject({
      method: "POST",
      url: `/api/v1/cron/review-queue/item-1/${action}`,
      headers: { "idempotency-key": "one-request" },
    });
    return { statusCode, error: (JSON.parse(body) as { error?: string }).error };
  };
}

describe.each(["retry", "dismiss"] as const)("repeating the request to %s a review item", (action) => {
  it("does nothing twice when it was done and only the answer was lost", async () => {
    const handler = vi.fn<Handler>(async () => ({ itemId: "item-1" }));
    let answers = 0;
    const send = await setUp(action, handler, () => {
      answers += 1;
      if (answers === 1) throw new Error("socket closed");
    });
    expect((await send()).statusCode).toBe(500);
    expect((await send()).statusCode).toBe(409);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does nothing twice when it may have been done, and says so", async () => {
    const message = "The retry was started, but its result couldn't be read.";
    const handler = vi.fn<Handler>(async () => {
      throw Object.assign(new ServiceUnavailableError(message), { mutationCommitted: true });
    });
    const send = await setUp(action, handler);
    expect(await send()).toEqual({ statusCode: 503, error: message });
    expect((await send()).statusCode).toBe(409);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each([new ConflictError({ message: "This schedule is paused." }), new Error("The Gateway is shutting down.")])(
    "may be sent again after it was refused: $message",
    async (refusal) => {
      const handler = vi.fn<Handler>(async () => ({ itemId: "item-1" })).mockRejectedValueOnce(refusal);
      const send = await setUp(action, handler);
      expect(await send()).toEqual({ statusCode: 409, error: refusal.message });
      expect((await send()).statusCode).toBe(200);
      expect(handler).toHaveBeenCalledTimes(2);
    },
  );
});
