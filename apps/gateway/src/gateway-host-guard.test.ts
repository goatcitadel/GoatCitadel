import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerGatewayHostGuard } from "./gateway-host-guard.js";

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
