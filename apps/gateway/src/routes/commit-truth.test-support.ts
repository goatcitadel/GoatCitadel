import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";

/** Keeps each request's key as the Gateway does. `onAnswer` runs before a successful answer goes out. */
export async function buildAppWithRequestKeys(
  routes: FastifyPluginAsync,
  services: Record<string, unknown>,
  onAnswer: () => void = () => {},
): Promise<FastifyInstance> {
  const claims = new Map<string, "pending" | "completed" | "failed">();
  const app = Fastify();
  await app.register(idempotencyHeaderPlugin, {
    mutationStore: {
      claim: ({ idempotencyKey }: { idempotencyKey: string }) => {
        const status = claims.get(idempotencyKey) ?? "failed";
        if (status !== "failed") return { outcome: "duplicate", record: { status } };
        claims.set(idempotencyKey, "pending");
        return { outcome: "claimed", record: { status: "pending" } };
      },
      markCompleted: ({ idempotencyKey }: { idempotencyKey: string }) => void claims.set(idempotencyKey, "completed"),
      markFailed: ({ idempotencyKey }: { idempotencyKey: string }) => void claims.set(idempotencyKey, "failed"),
    } as never,
  });
  app.decorate("services", services as never);
  await app.register(async (scope) => {
    scope.addHook("preSerialization", async (_request, reply, payload) => {
      if (reply.statusCode < 300) onAnswer();
      return payload;
    });
    await scope.register(routes);
  });
  return app;
}
