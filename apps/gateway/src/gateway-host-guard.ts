import { isIP } from "node:net";
import type { FastifyInstance } from "fastify";

function normalizeHost(value: string): string | undefined {
  const name = value.toLowerCase();
  if (name === "0.0.0.0" || name === "::") return;
  if (isIP(name)) return name;
  if (name.length > 253 || !name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    return;
  return name;
}

/** Bind addresses and HTTP authorities are distinct. Wildcard binds grant no hosts. */
export function registerGatewayHostGuard(app: FastifyInstance, env = process.env) {
  const accepted = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const raw of [
    env.GATEWAY_HOST,
    ...(env.GOATCITADEL_ALLOWED_HOSTS ?? "").split(","),
    ...(env.GOATCITADEL_TAILNET_DEV_HOSTS ?? "").split(","),
  ]) {
    const name = normalizeHost((raw ?? "").trim().replace(/^\[([:\da-f]+)\]$/i, "$1"));
    if (name) accepted.add(name);
  }
  app.addHook("onRequest", async (request, reply) => {
    const authority = request.raw.headers.host ?? "";
    const match = /^(?:\[([:\da-f]+)\]|([a-z0-9.-]+))(?::(\d{1,5}))?$/i.exec(authority);
    const host = match && normalizeHost(match[1] ?? match[2] ?? "");
    if (!host || !accepted.has(host) || (match?.[3] && (+match[3] === 0 || +match[3] > 65535))) {
      return reply.code(421).send({ error: "Unrecognized Gateway host" });
    }
  });
}
