import { isIPv6 } from "node:net";
import { refuseRequestsToOwnPort } from "@goatcitadel/policy-engine";
import type { FastifyInstance } from "fastify";

function normalizeHost(value: string): string | undefined {
  const name = value.toLowerCase();
  if (name === "0.0.0.0" || name.includes("%")) return;
  if (name.startsWith("[") || name.includes(":")) {
    const literal = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
    if (!isIPv6(literal)) return;
    // Use the same IPv6 serialization as browser authorities, including for wildcard binds.
    const address = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
    return address === "::" ? undefined : address;
  }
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
    const name = normalizeHost((raw ?? "").trim());
    if (name) accepted.add(name);
  }
  app.addHook("onRequest", async (request, reply) => {
    const authority = request.raw.headers.host ?? "";
    const match = /^(\[[:\da-f.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(authority);
    const host = match && normalizeHost(match[1] ?? "");
    if (!host || !accepted.has(host) || (match?.[2] && (+match[2] === 0 || +match[2] > 65535))) {
      return reply.code(421).send({ error: "Unrecognized Gateway host" });
    }
  });
}

/** While this Gateway listens, no tool, browser page or redirect may call its own API back. */
export function refuseRequestsToThisGateway(app: FastifyInstance) {
  let release: Array<() => void> = [];
  app.addHook("onListen", async () => {
    release = app.addresses().map(({ port }) => refuseRequestsToOwnPort(port));
  });
  app.addHook("onClose", async () => {
    for (const allow of release) allow();
  });
}
