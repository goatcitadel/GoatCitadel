import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeGatewayAddress } from "./gateway-liveness-probe.js";

const servers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          (server as http.Server).closeAllConnections?.();
          server.close(resolve);
        }),
    ),
  );
});

async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function listenHttp(status: number): Promise<number> {
  return listen(
    http.createServer((_request, response) => {
      response.statusCode = status;
      response.end("{}");
    }),
  );
}

async function closedPort(): Promise<number> {
  const port = await listenHttp(200);
  await new Promise((resolve) => servers.pop()!.close(resolve));
  return port;
}

describe("probeGatewayAddress", () => {
  it("names the address when something answers on the Gateway's port, whatever the status", async () => {
    const port = await listenHttp(503);
    await expect(probeGatewayAddress({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) })).resolves.toEqual({
      state: "answering",
      origin: `http://127.0.0.1:${port}`,
    });
  });

  it("reports stopped only when the connection is refused", async () => {
    const port = await closedPort();
    await expect(probeGatewayAddress({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) })).resolves.toEqual({
      state: "stopped",
    });
  });

  it("accepts an IPv6 host written with or without brackets", async () => {
    const port = await closedPort();
    for (const host of ["[::1]", "::1"]) {
      await expect(probeGatewayAddress({ GATEWAY_HOST: host, GATEWAY_PORT: String(port) })).resolves.toEqual({
        state: "stopped",
      });
    }
  });

  it("asks loopback when the Gateway listens on every interface", async () => {
    const port = await listenHttp(200);
    await expect(probeGatewayAddress({ GATEWAY_HOST: "0.0.0.0", GATEWAY_PORT: String(port) })).resolves.toEqual({
      state: "answering",
      origin: `http://127.0.0.1:${port}`,
    });
  });

  it("cannot confirm a stop when the far side drops the connection", async () => {
    const port = await listen(net.createServer((socket) => socket.destroy()));
    await expect(probeGatewayAddress({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) })).resolves.toMatchObject(
      { state: "unconfirmed", origin: `http://127.0.0.1:${port}` },
    );
  });

  it("cannot confirm a stop when the address does not answer in time", async () => {
    const port = await listen(http.createServer(() => undefined));
    await expect(
      probeGatewayAddress({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: String(port) }, 100),
    ).resolves.toMatchObject({ state: "unconfirmed", reason: expect.stringMatching(/did not answer/u) });
  });

  it("cannot confirm a stop when the host name does not resolve", async () => {
    await expect(
      probeGatewayAddress({ GATEWAY_HOST: "goatcitadel-probe.invalid", GATEWAY_PORT: "8787" }),
    ).resolves.toMatchObject({ state: "unconfirmed" });
  });

  it("cannot confirm a stop when the port setting is not a port", async () => {
    await expect(probeGatewayAddress({ GATEWAY_HOST: "127.0.0.1", GATEWAY_PORT: "eighty" })).resolves.toMatchObject({
      state: "unconfirmed",
      reason: expect.stringMatching(/GATEWAY_PORT/u),
    });
  });
});
