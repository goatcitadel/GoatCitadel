import { isHostAllowed } from "@goatcitadel/policy-engine";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { refuseRequestsToThisGateway, registerGatewayHostGuard } from "./gateway-host-guard.js";

it("matches equivalent IPv6 spellings without admitting unspecified or unrelated hosts", async () => {
  const app = Fastify();
  registerGatewayHostGuard(app, {
    GATEWAY_HOST: "2001:0db8:0000:0000:0000:0000:0000:0001",
    GOATCITADEL_ALLOWED_HOSTS: "[2001:DB8::2],0:0:0:0:0:0:0:0,fe80::1%eth0,[::ffff:192.0.2.1]",
  });
  app.get("/", async () => "ok");
  try {
    for (const host of [
      "[2001:db8::1]:8787",
      "[2001:0db8:0:0:0:0:0:2]",
      "[0:0:0:0:0:0:0:1]",
      "[::ffff:c000:201]",
      "[::ffff:192.0.2.1]",
    ]) {
      expect((await app.inject({ url: "/", headers: { host } })).statusCode).toBe(200);
    }
    for (const host of ["[::]", "[0:0:0:0:0:0:0:0]", "[2001:db8::3]", "[fe80::1]", "[2001:db8::1]:0", "[127.0.0.1]"]) {
      expect((await app.inject({ url: "/", headers: { host } })).statusCode).toBe(421);
    }
  } finally {
    await app.close();
  }
});

it("admits only configured authorities before auth, including on wildcard binds", async () => {
  const app = Fastify();
  registerGatewayHostGuard(app, { GATEWAY_HOST: "0.0.0.0", GOATCITADEL_ALLOWED_HOSTS: "desk.example,100.64.0.2" });
  app.get("/", async () => "ok");
  try {
    for (const host of ["localhost:8788", "127.0.0.1", "[::1]:8888", "DESK.example", "100.64.0.2"]) {
      expect((await app.inject({ url: "/", headers: { host } })).statusCode).toBe(200);
    }
    for (const host of ["unknown.example", "0.0.0.0", "localhost:99999", "localhost.invalid", "desk.example."]) {
      expect((await app.inject({ url: "/", headers: { host } })).statusCode).toBe(421);
    }
  } finally {
    await app.close();
  }
});

it("keeps tools away from the address it listens on, for as long as it listens", async () => {
  const app = Fastify();
  refuseRequestsToThisGateway(app);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const allowlist = ["127.0.0.1", "localhost"];
  try {
    expect(isHostAllowed(`${url}/api`, allowlist)).toBe(false);
    expect(isHostAllowed(url.replace("127.0.0.1", "localhost"), allowlist)).toBe(false);
    expect(isHostAllowed("http://127.0.0.1:1/", allowlist)).toBe(true);
  } finally {
    await app.close();
  }
  expect(isHostAllowed(url, allowlist)).toBe(true);
});
