import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { findAnsweringGateway } from "./gateway-liveness-probe.js";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function listen(status: number): Promise<number> {
  const server = http.createServer((_request, response) => {
    response.statusCode = status;
    response.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

describe("findAnsweringGateway", () => {
  it("names the address when something answers on the Gateway's port, whatever the status", async () => {
    const port = await listen(503);
    await expect(findAnsweringGateway({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) })).resolves.toBe(
      `http://127.0.0.1:${port}`,
    );
  });

  it("returns nothing when the port is closed", async () => {
    const port = await listen(200);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    await expect(findAnsweringGateway({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) })).resolves.toBe(
      undefined,
    );
  });

  it("accepts an IPv6 host written with or without brackets", async () => {
    const port = await listen(200);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    for (const host of ["[::1]", "::1"]) {
      await expect(findAnsweringGateway({ GATEWAY_HOST: host, GATEWAY_PORT: String(port) })).resolves.toBe(undefined);
    }
  });

  it("asks loopback when the Gateway listens on every interface", async () => {
    const port = await listen(200);
    await expect(findAnsweringGateway({ GATEWAY_HOST: "0.0.0.0", GATEWAY_PORT: String(port) })).resolves.toBe(
      `http://127.0.0.1:${port}`,
    );
  });
});
