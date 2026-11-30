const DEFAULT_GATEWAY_HOST = "127.0.0.1";
const DEFAULT_GATEWAY_PORT = 8787;
const CONNECTION_REFUSED_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

/**
 * Finds a Gateway already answering on this runtime's address (`GATEWAY_HOST`/`GATEWAY_PORT`, as the
 * Gateway itself reads them), so offline maintenance such as a restore can refuse to run beside it.
 * Any HTTP answer counts, and so does a connection that never answers: only a refused connection
 * means nothing is there.
 */
export async function findAnsweringGateway(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 1_500,
): Promise<string | undefined> {
  // `new URL(...).hostname` keeps the brackets of an IPv6 literal; accept both spellings.
  const configuredHost = (env.GATEWAY_HOST?.trim() || DEFAULT_GATEWAY_HOST).replace(/^\[(.*)\]$/u, "$1");
  const host = configuredHost === "0.0.0.0" || configuredHost === "::" ? DEFAULT_GATEWAY_HOST : configuredHost;
  const port = Number(env.GATEWAY_PORT?.trim() || DEFAULT_GATEWAY_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  const origin = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  try {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    await response.body?.cancel();
    return origin;
  } catch (error) {
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    return typeof code === "string" && CONNECTION_REFUSED_CODES.has(code) ? undefined : origin;
  }
}
