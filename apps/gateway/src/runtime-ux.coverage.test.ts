import { SESSION_CONTROL_GENERATION_HEADER, SESSION_CONTROL_TOKEN_HEADER } from "@goatcitadel/contracts";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayLogger, createTerminalReporter } from "./runtime-ux.js";

describe("runtime logger coverage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("honors explicit logger levels independently of metadata verbosity", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const logger = createGatewayLogger(false);
    logger.debug("default debug stays hidden");
    createTerminalReporter({ scope: "test", verbose: false }).trace("reporter trace stays hidden");
    logger.level = "debug";
    logger.debug({ hiddenDetail: "detail" }, "explicit debug");
    logger.child({}, { level: "trace" }).trace("explicit child trace");

    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toContain("explicit debug");
    expect(log.mock.calls[0]?.[0]).not.toContain("hiddenDetail");
    expect(log.mock.calls[1]?.[0]).toContain("explicit child trace");
  });

  it("interpolates logger arguments and preserves redaction", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logger = createGatewayLogger(false);
    const credential = "interpolated-sensitive-value";
    logger.info("Listening on %s:%d", "localhost", 8787, "unused argument");
    logger.warn({ operation: "connect" }, "Credentials %j", { password: credential });
    logger.warn(new Error("refused"), "Retry %d", 2);

    expect(log.mock.calls[0]?.[0]).toContain("Listening on localhost:8787");
    expect(log.mock.calls[0]?.[0]).not.toContain("unused argument");
    expect(warn.mock.calls[0]?.[0]).toContain('Credentials {"password":"[redacted]"}');
    expect(warn.mock.calls[0]?.[0]).not.toContain(credential);
    expect(warn.mock.calls[1]?.[0]).toContain("Retry 2");
    expect(warn.mock.calls[1]?.[0]).toContain("refused");
  });

  it("serializes nested BigInt metadata without loss of precision", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logger = createGatewayLogger(true);
    logger.warn({ timing: { samples: [9007199254740993n] } }, "Slow operation");

    expect(warn.mock.calls[0]?.[0]).toContain('"samples":["9007199254740993"]');
  });

  it("sanitizes circular metadata without crashing in verbose mode", () => {
    const logger = createGatewayLogger(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const circular: Record<string, unknown> = {
      authMode: "token",
      queryParam: "access_token",
    };
    circular.self = circular;
    circular.list = [circular];

    expect(() => {
      logger.warn(
        circular,
        "assistant.auth.token.queryParam is deprecated for normal gateway requests; only SSE bridge tokens still use query parameters.",
      );
    }).not.toThrow();
    expect(warnSpy).toHaveBeenCalled();
  });

  it("summarizes verbose Fastify request metadata instead of dumping socket internals", () => {
    const logger = createGatewayLogger(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const req = {
      id: "req-1",
      method: "GET",
      url: "/health",
      routeOptions: { url: "/health" },
      correlationId: "corr-1",
      authActorSource: "none",
      raw: {
        method: "GET",
        url: "/health",
        socket: {
          parser: {
            incoming: "[Circular]",
          },
        },
      },
    };

    logger.info({ req }, "incoming request");

    const output = String(logSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain("incoming request");
    expect(output).toContain('"method":"GET"');
    expect(output).toContain('"url":"/health"');
    expect(output).toContain('"route":"/health"');
    expect(output).toContain('"correlationId":"corr-1"');
    expect(output).not.toContain("socket");
    expect(output).not.toContain("parser");
  });

  it.each([
    [false, ""],
    [true, ""],
    [false, "/"],
    [true, "/"],
  ] as const)("omits signed trigger query strings (verbose=%s, suffix=%s)", (verbose, suffix) => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = "/api/v1/triggers/fixture/fire" + suffix;
    createGatewayLogger(verbose).warn(
      {
        req: { method: "POST", url: url + "?%74oken=fixture-sensitive-query" },
      },
      "rejected webhook request",
    );
    const output = String(log.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain(url);
    expect(output).not.toContain("fixture-sensitive-query");
  });

  it("redacts sensitive log metadata keys", () => {
    const logger = createGatewayLogger(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    logger.warn(
      {
        provider_api_key: "sk-test",
        connector_secret_value: "secret-value",
        nested: {
          refreshToken: "refresh-token",
        },
      },
      "sensitive metadata",
    );

    const output = String(warnSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain("sk-test");
    expect(output).not.toContain("secret-value");
    expect(output).not.toContain("refresh-token");
  });

  it("redacts sensitive contains-key and high-confidence embedded secrets in strings", () => {
    const logger = createGatewayLogger(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    logger.warn(
      {
        apiKeyHash: "some-api-key-hash",
        passwordHint: "my-password-hint",
        secretValue_v2: "some-secret-value-v2",
        message: "auth failed with Bearer sk-LIVE1234567890abcdefABCDEF token in the header",
        error: new Error("connection to sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 failed"),
      },
      "sensitive info",
    );

    const output = String(warnSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain("some-api-key-hash");
    expect(output).not.toContain("my-password-hint");
    expect(output).not.toContain("some-secret-value-v2");
    expect(output).not.toContain("sk-LIVE1234567890abcdefABCDEF");
    expect(output).not.toContain("sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
  });

  it("redacts the session-control token header from terminal request metadata while keeping the generation", () => {
    const logger = createGatewayLogger(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const secret = "b".repeat(64);

    logger.info(
      {
        [SESSION_CONTROL_TOKEN_HEADER]: secret,
        headers: {
          "x-goatcitadel-session-control-token": secret,
          [SESSION_CONTROL_GENERATION_HEADER.toLowerCase()]: "9",
        },
      },
      "incoming control request",
    );

    const output = String(logSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain("incoming control request");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(secret);
    // The non-secret generation counter stays observable.
    expect(output).toContain('"x-goatcitadel-control-generation":"9"');
  });

  it("redacts the session-control token header from terminal error metadata", () => {
    const logger = createGatewayLogger(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secret = "c".repeat(64);

    logger.warn(
      {
        [SESSION_CONTROL_TOKEN_HEADER.toUpperCase()]: secret,
        error: new Error("control token rejected"),
      },
      "control auth failed",
    );

    const output = String(warnSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(secret);
  });

  it("honors Fastify route-level silent logging for credential-bearing routes", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = Fastify({ loggerInstance: createGatewayLogger(true) });
    app.post("/secure", { logLevel: "silent" }, async (request) => {
      request.log.info({ body: request.body }, "secure credential request");
      return { ok: true };
    });
    await app.ready();
    logSpy.mockClear();
    warnSpy.mockClear();
    errorSpy.mockClear();

    const response = await app.inject({
      method: "POST",
      url: "/secure",
      payload: { secret: "SECURE_ROUTE_CANARY_20260807" },
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    const emitted = JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(emitted).not.toContain("secure credential request");
    expect(emitted).not.toContain("SECURE_ROUTE_CANARY_20260807");
  });
});
