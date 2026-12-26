/**
 * The Playwright runtime boundary shared by the browser tools and the HTML renderer: lazy module
 * load, the hardened Chromium launch, and the operator-facing diagnostic when the browser is not
 * installed. Nothing here installs anything; an operator must install Chromium themselves.
 */

export const BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_CODE = "browser_chromium_manual_install_required" as const;
export const BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_MESSAGE =
  'Playwright Chromium is unavailable. Automatic installation is disabled; an operator must install workspace dependencies, run "pnpm --filter @goatcitadel/policy-engine exec playwright install chromium", and retry.' as const;

export const BROWSER_CHROMIUM_SECURITY_ARGS: readonly string[] = Object.freeze([
  // Browser-context proxies do not cover WebRTC's direct UDP candidates.
  // Refuse non-proxied UDP so hostile pages cannot use STUN/ICE to reach
  // loopback, LAN, or metadata endpoints outside the guarded SOCKS proxy.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
]);

/**
 * Launch options that keep Chromium from crashing while it starts on Linux.
 *
 * Chromium adds FC_FONTATIONS=1 to its own environment from a worker thread. When the variable is new, glibc before
 * 2.41 can move the environment and free the old copy while another thread reads it, and the browser dies with signal
 * 11. When it is already set, nothing moves. The value is the one Chromium uses, so the browser behaves the same.
 */
export function chromiumLaunchEnvironment(
  platform: NodeJS.Platform = process.platform,
  source: NodeJS.ProcessEnv = process.env,
): { env?: Record<string, string> } {
  if (platform !== "linux") return {};
  const inherited = Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return { env: { FC_FONTATIONS: "1", ...Object.fromEntries(inherited) } };
}

/** The narrowest Playwright surface the launcher needs; callers refine the browser type they expect. */
export interface PlaywrightLauncherLike<TBrowser> {
  chromium: {
    launch: (options: { headless: boolean; args?: string[]; env?: Record<string, string> }) => Promise<TBrowser>;
  };
}

export async function loadPlaywright<
  TModule extends PlaywrightLauncherLike<unknown> = PlaywrightLauncherLike<unknown>,
>(): Promise<TModule> {
  const moduleName = "playwright";
  // A library bundled in Playwright replaces the process's fetch while it loads. Guarded requests would then pair
  // Node's built-in client with our undici connections, which newer Node versions refuse until a restart.
  const ownFetch = globalThis.fetch;
  try {
    const loaded = await import(moduleName);
    return loaded as TModule;
  } catch (error) {
    throw browserChromiumManualRequiredError(error);
  } finally {
    globalThis.fetch = ownFetch;
  }
}

export async function launchPlaywrightChromium<TBrowser>(
  playwright: PlaywrightLauncherLike<TBrowser>,
  headless: boolean,
): Promise<TBrowser> {
  const launchOptions = { headless, args: [...BROWSER_CHROMIUM_SECURITY_ARGS], ...chromiumLaunchEnvironment() };
  try {
    return await playwright.chromium.launch(launchOptions);
  } catch (error) {
    if (isMissingPlaywrightBrowserError(error)) throw browserChromiumManualRequiredError(error);
    throw error;
  }
}

export function isMissingPlaywrightBrowserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /browsertype\.launch: executable doesn't exist/i.test(message);
}

export function browserChromiumManualRequiredError(cause: unknown): Error {
  return new Error(
    `${BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_CODE}: ${BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_MESSAGE}`,
    { cause },
  );
}
