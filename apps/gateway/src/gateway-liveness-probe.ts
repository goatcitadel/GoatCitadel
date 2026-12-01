const DEFAULT_GATEWAY_HOST = "127.0.0.1";
const DEFAULT_GATEWAY_PORT = 8787;

export type GatewayAddressProbe =
  | { state: "stopped" }
  | { state: "answering"; origin: string }
  | { state: "unconfirmed"; origin: string; reason: string };

/**
 * Checks the Gateway's address for this runtime (`GATEWAY_HOST`/`GATEWAY_PORT`, as the Gateway itself
 * reads them), so offline maintenance such as a restore can refuse to run beside it. Any HTTP answer
 * means it is running. Only a refused connection means nothing is there: a dropped connection, a
 * timeout or a name that does not resolve proves nothing, so the probe reports it as unconfirmed.
 */
export async function probeGatewayAddress(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 1_500,
): Promise<GatewayAddressProbe> {
  // `new URL(...).hostname` keeps the brackets of an IPv6 literal; accept both spellings.
  const configuredHost = (env.GATEWAY_HOST?.trim() || DEFAULT_GATEWAY_HOST).replace(/^\[(.*)\]$/u, "$1");
  const host = configuredHost === "0.0.0.0" || configuredHost === "::" ? DEFAULT_GATEWAY_HOST : configuredHost;
  const rawPort = env.GATEWAY_PORT?.trim() || String(DEFAULT_GATEWAY_PORT);
  const origin = `http://${host.includes(":") ? `[${host}]` : host}:${rawPort}`;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { state: "unconfirmed", origin, reason: "GATEWAY_PORT is not a port number" };
  }
  try {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    await response.body?.cancel();
    return { state: "answering", origin };
  } catch (error) {
    return describeProbeFailure(error, origin, timeoutMs);
  }
}

function describeProbeFailure(error: unknown, origin: string, timeoutMs: number): GatewayAddressProbe {
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  if (code === "ECONNREFUSED") return { state: "stopped" };
  if (error instanceof Error && error.name === "TimeoutError") {
    return { state: "unconfirmed", origin, reason: `it did not answer within ${timeoutMs} ms` };
  }
  const detail = typeof code === "string" ? code : error instanceof Error ? error.message : String(error);
  return { state: "unconfirmed", origin, reason: `the check failed (${detail})` };
}
