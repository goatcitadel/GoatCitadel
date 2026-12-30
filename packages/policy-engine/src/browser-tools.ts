/* eslint-disable max-lines */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  BrowserSessionAccessCheck,
  BrowserSessionGrantScope,
  BrowserSessionStateSummary,
  ResearchSearchResponse,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { clampInt, resolveWebSearchEngineCandidates } from "@goatcitadel/contracts";
import { startBrowserEgressProxy, type BrowserEgressProxy } from "./browser-egress-proxy.js";
import { createUntrustedContentEnvelope } from "./browser-content-guard.js";
import { rankBrowserSearchHits, type BrowserSearchHit } from "./browser-search-relevance.js";
import { stripHtmlNoiseTags, stripHtmlTags } from "./html-noise.js";
import { assertHostAllowed, assertNotPrivateOrReservedHost, fetchAllowlisted } from "./sandbox/network-guard.js";
import { assertToolWritePath } from "./sandbox/tool-write-gate.js";
import {
  FIRECRAWL_SEARCH_PAUSE_MS,
  FirecrawlUnavailableError,
  isFirecrawlConnectFailure,
  isFirecrawlCoolingDown,
  isFirecrawlSearchPaused,
  recordFirecrawlConnectFailure,
  recordFirecrawlSearch,
  recordFirecrawlSuccess,
} from "./firecrawl-reachability.js";
import {
  BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_CODE,
  BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_MESSAGE,
  launchPlaywrightChromium,
  loadPlaywright,
} from "./playwright-runtime.js";
import { normalizeFirecrawlApiKeyEnvName } from "./safe-env-name.js";
import { pinFirecrawlEndpoint, type FirecrawlOperatorEndpoint } from "./firecrawl-endpoint.js";
import {
  executeOfficialResearchSearch,
  hasOfficialSearchCredentials,
  isInternalInfrastructureSearchQuery,
  isOfficialResearchSearchInvocation,
  isSensitiveOfficialSearchQuery,
  resolveOfficialSearchProviders,
  type ResolveOfficialSearchCredential,
} from "./research-search-official-providers.js";
import type { ShareableOfficialSearch } from "./tool-executor/chat-work-hooks.js";

type BrowserToolName =
  | "browser.search"
  | "browser.navigate"
  | "browser.extract"
  | "browser.screenshot"
  | "browser.interact"
  | "browser.cookies.get"
  | "browser.cookies.set"
  | "browser.cookies.clear"
  | "browser.storage.get"
  | "browser.storage.set"
  | "browser.storage.clear"
  | "browser.context.configure";

export interface BrowserExecutionContext {
  sessionId?: string;
  actorId?: string;
  runId?: string;
  signal?: AbortSignal;
  matchedGrantAllowedHosts?: string[];
  fullWebAccess?: boolean;
  assertBrowserSessionAccess?: (check: BrowserSessionAccessCheck) => void | Promise<void>;
  /** Process-local protected credential lookup; never serialized into browser tool arguments. */
  resolveCredential?: ResolveOfficialSearchCredential;
  /** Keychain-held Firecrawl key; the configured environment variable stays the fallback. */
  resolveFirecrawlCredential?: (baseUrl: string) => Promise<string | undefined>;
  /** The operator's Firecrawl endpoint; when present, tool arguments cannot name another one. */
  resolveFirecrawlEndpoint?: () => FirecrawlOperatorEndpoint;
  /** Present when this official search may use the answer of the same search in another chat. */
  shareOfficialSearch?: (search: Omit<ShareableOfficialSearch, "request">) => Promise<ResearchSearchResponse>;
}

interface BrowserStepInput {
  action: "click" | "type" | "press" | "wait_for_selector" | "wait";
  selector?: string;
  text?: string;
  key?: string;
  timeoutMs?: number;
}

function shouldEnforceNetworkAllowlist(config: ToolPolicyConfig): boolean {
  void config;
  return true;
}

function assertHostAllowedForConfig(
  hostOrUrl: string,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): void {
  void shouldEnforceNetworkAllowlist(config);
  assertHostAllowed(hostOrUrl, resolveNetworkAllowlist(config, executionContext));
  const grantAllowlist = executionContext?.matchedGrantAllowedHosts?.map((entry) => entry.trim()).filter(Boolean);
  if (grantAllowlist && grantAllowlist.length > 0) {
    assertHostAllowed(hostOrUrl, grantAllowlist);
  }
}

function resolveNetworkAllowlist(config: ToolPolicyConfig, executionContext?: BrowserExecutionContext): string[] {
  return executionContext?.fullWebAccess === true
    ? [...config.sandbox.networkAllowlist, "*"]
    : config.sandbox.networkAllowlist;
}

function getGrantHostAllowlist(executionContext?: BrowserExecutionContext): string[] {
  return executionContext?.matchedGrantAllowedHosts?.map((entry) => entry.trim()).filter(Boolean) ?? [];
}

function hasGrantHostConstraints(executionContext?: BrowserExecutionContext): boolean {
  return getGrantHostAllowlist(executionContext).length > 0;
}

function assertHostAllowedForGrant(hostOrUrl: string, executionContext?: BrowserExecutionContext): void {
  const grantAllowlist = getGrantHostAllowlist(executionContext);
  if (grantAllowlist.length > 0) {
    assertHostAllowed(hostOrUrl, grantAllowlist);
  }
}

function isHostAllowedForGrant(hostOrUrl: string, executionContext?: BrowserExecutionContext): boolean {
  try {
    assertHostAllowedForGrant(hostOrUrl, executionContext);
    return true;
  } catch {
    return false;
  }
}

type BrowserCookieRecord = {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Lax" | "None" | "Strict";
};

type BrowserStorageBucket = Record<string, Record<string, string>>;

type BrowserSessionState = {
  cookies: BrowserCookieRecord[];
  localStorage: BrowserStorageBucket;
  sessionStorage: BrowserStorageBucket;
  locale?: string;
  timezoneId?: string;
  geolocation?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  };
  extraHTTPHeaders?: Record<string, string>;
  httpCredentials?: {
    username: string;
    password: string;
  };
  updatedAt: number;
};

type BrowserPageStateMode = "stateless" | "session";

export { BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_CODE, BROWSER_CHROMIUM_MANUAL_REQUIRED_DIAGNOSTIC_MESSAGE };

const browserSessionStates = new Map<string, { state: BrowserSessionState; lastAccess: number }>();
const MAX_BROWSER_SESSION_STATES = 128;
const BROWSER_SEARCH_SENSITIVE_QUERY_REFUSAL =
  "browser.search refused: the query names internal infrastructure or a secret; remove it and search again.";

export function describeBrowserSessionState(sessionId: string): BrowserSessionStateSummary {
  const entry = browserSessionStates.get(sessionId);
  if (!entry) {
    return createUnavailableBrowserSessionStateSummary();
  }
  const state = entry.state;
  return {
    availability: isBrowserSessionStateEmpty(state) ? "empty" : "present",
    source: "policy_engine_memory",
    retention: "volatile",
    valuesHidden: true,
    updatedAt: new Date(state.updatedAt).toISOString(),
    cookies: summarizeBrowserCookies(state.cookies),
    localStorage: summarizeBrowserStorage(state.localStorage),
    sessionStorage: summarizeBrowserStorage(state.sessionStorage),
    context: {
      locale: state.locale,
      timezoneId: state.timezoneId,
      geolocationConfigured: Boolean(state.geolocation),
      extraHTTPHeadersCount: Object.keys(state.extraHTTPHeaders ?? {}).length,
      httpCredentialsConfigured: Boolean(state.httpCredentials),
    },
  };
}

/** Browser handles close per operation; this drops only the named session's volatile state. */
export function forgetBrowserSessionState(sessionId: string): boolean {
  if (!sessionId.trim()) throw new Error("Browser state cleanup requires an exact session owner.");
  return browserSessionStates.delete(sessionId);
}

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (
    name === "browser.search" ||
    name === "browser.navigate" ||
    name === "browser.extract" ||
    name === "browser.screenshot" ||
    name === "browser.interact" ||
    name === "browser.cookies.get" ||
    name === "browser.cookies.set" ||
    name === "browser.cookies.clear" ||
    name === "browser.storage.get" ||
    name === "browser.storage.set" ||
    name === "browser.storage.clear" ||
    name === "browser.context.configure"
  );
}

export async function executeBrowserTool(
  toolName: BrowserToolName,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  if (toolName === "browser.search") {
    return withUntrustedBrowserEnvelope(toolName, await executeBrowserSearch(args, config, executionContext));
  }
  if (toolName === "browser.navigate") {
    return withUntrustedBrowserEnvelope(toolName, await executeBrowserNavigate(args, config, executionContext));
  }
  if (toolName === "browser.extract") {
    return withUntrustedBrowserEnvelope(toolName, await executeBrowserExtract(args, config, executionContext));
  }
  if (toolName === "browser.screenshot") {
    return withUntrustedBrowserEnvelope(toolName, await executeBrowserScreenshot(args, config, executionContext));
  }
  if (toolName === "browser.interact") {
    return executeBrowserInteract(args, config, executionContext);
  }
  if (toolName === "browser.cookies.get") {
    return executeBrowserCookiesGet(args, config, executionContext);
  }
  if (toolName === "browser.cookies.set") {
    return executeBrowserCookiesSet(args, config, executionContext);
  }
  if (toolName === "browser.cookies.clear") {
    return executeBrowserCookiesClear(args, executionContext);
  }
  if (toolName === "browser.storage.get") {
    return executeBrowserStorageGet(args, executionContext);
  }
  if (toolName === "browser.storage.set") {
    return executeBrowserStorageSet(args, config, executionContext);
  }
  if (toolName === "browser.storage.clear") {
    return executeBrowserStorageClear(args, executionContext);
  }
  return executeBrowserContextConfigure(args, executionContext);
}

async function executeBrowserSearch(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const query = asNonEmptyString(args.query, "query");
  const rawEngine = asString(args.engine)?.toLowerCase();
  const requestedBackend = normalizeSearchBackend(asString(args.backend));
  if (isOfficialResearchSearchInvocation(args)) {
    const providers = resolveOfficialSearchProviders(args);
    assertOfficialSearchProviderHostsAllowed(providers, config, executionContext);
    const search = {
      query,
      mode: args.mode === "research" ? ("research" as const) : ("quick" as const),
      providers,
      maxResults: clampInt(args.limit ?? args.maxResults, args.mode === "research" ? 10 : 5, 1, 20),
      freshness: normalizeResearchFreshness(args.freshness),
    };
    const resolveCredential = executionContext?.resolveCredential;
    const run = () =>
      executeOfficialResearchSearch(search, {
        signal: executionContext?.signal,
        resolveCredential,
        additionalAllowlists: [resolveNetworkAllowlist(config, executionContext)],
      });
    const share = isSensitiveOfficialSearchQuery(query) ? undefined : executionContext?.shareOfficialSearch;
    const response = await (share
      ? share({
          search,
          run,
          assertStillAllowed: async () => assertOfficialSearchProviderHostsAllowed(providers, config, executionContext),
          hasKeysFor: ({ providerAttempts = [] }) =>
            hasOfficialSearchCredentials(
              providerAttempts.filter(({ status }) => status === "succeeded").map(({ provider }) => provider),
              { resolveCredential },
            ),
        })
      : run());
    return {
      ...response,
      action: "search",
      backend: "official",
      backendUsed: response.routing?.successfulProviders.length ? true : false,
      attemptedEngines: response.routing?.attemptedProviders ?? [],
      fallbackUsed: response.routing?.fallbackUsed ?? false,
    };
  }
  // The official path applies its own stricter check; native and Firecrawl search
  // refuse here, before any page or request leaves the machine.
  if (isInternalInfrastructureSearchQuery(query)) {
    throw new Error(BROWSER_SEARCH_SENSITIVE_QUERY_REFUSAL);
  }
  const requestedEngine = normalizeSearchEngine(rawEngine) ?? "auto";
  const requestedReadBackend = requestedBackend === "firecrawl" ? "firecrawl" : "native";
  const limit = clampInt(args.limit ?? args.maxResults, 5, 1, 25);
  if (requestedReadBackend === "firecrawl") {
    return await executeBrowserSearchFirecrawlFirst(query, requestedEngine, limit, args, config, executionContext);
  }

  const nativeResult = await executeBrowserSearchNative(
    query,
    requestedEngine,
    requestedBackend === "ollama" ? "ollama" : undefined,
    limit,
    args,
    config,
    executionContext,
  );
  return {
    ...nativeResult,
    backend: "native",
    backendUsed: true,
  };
}

/** Why a search left Firecrawl for the built-in engines. Chat words its notice from this, never from raw error text. */
type FirecrawlFallbackCause = "unavailable" | "no_results" | "paused";

/** One chat's pause for one endpoint. The endpoint may carry a token, so only a digest of it is kept. */
function firecrawlPauseKey(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): string | undefined {
  if (!executionContext?.sessionId) return undefined;
  try {
    const { baseUrl } = resolveFirecrawlRuntimeConfig(args, executionContext);
    return createHash("sha256")
      .update(JSON.stringify([baseUrl, executionContext.sessionId]))
      .digest("hex");
  } catch {
    // The call names an endpoint it may not use. The search itself refuses it and says why.
    return undefined;
  }
}

async function executeBrowserSearchFirecrawlFirst(
  query: string,
  requestedEngine: "auto" | "duckduckgo" | "bing" | "google",
  limit: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const fallbackAllowed = asBoolean(args.firecrawlFallbackToNative, true);
  const pauseKey = fallbackAllowed ? firecrawlPauseKey(args, executionContext) : undefined;
  const paused = pauseKey !== undefined && isFirecrawlSearchPaused(pauseKey);
  const askFirecrawl = async (): Promise<{ found: boolean; answer: Record<string, unknown> }> => {
    const { found, ...firecrawl } = await executeBrowserSearchViaFirecrawl(
      query,
      limit,
      args,
      config,
      executionContext,
    );
    if (found && pauseKey) recordFirecrawlSearch(pauseKey, "found");
    const answer = {
      ...firecrawl,
      action: "search",
      requestedEngine,
      attemptedEngines: ["firecrawl"],
      backend: "firecrawl",
      backendUsed: true,
      fallbackUsed: false,
    };
    return { found, answer };
  };
  let fallback: { fallbackCause: FirecrawlFallbackCause; fallbackReason: string };
  let emptyAnswer: Record<string, unknown> | undefined;
  if (paused) {
    const minutes = Math.round(FIRECRAWL_SEARCH_PAUSE_MS / 60_000);
    fallback = {
      fallbackCause: "paused",
      fallbackReason: `Firecrawl twice found nothing where the built-in search engines did, so searches in this chat skip it for up to ${minutes} minutes.`,
    };
  } else {
    try {
      const { found, answer } = await askFirecrawl();
      // Results that policy hid still count as found: nothing may ask a second provider for them.
      if (found || !fallbackAllowed) return answer;
      emptyAnswer = answer;
      fallback = { fallbackCause: "no_results", fallbackReason: "Firecrawl returned no results." };
    } catch (firecrawlError) {
      if (!fallbackAllowed) throw firecrawlError;
      fallback = { fallbackCause: "unavailable", fallbackReason: (firecrawlError as Error).message };
    }
  }
  // Firecrawl's own answer, where the backup has none: a backup that cannot run must not turn "nothing found" into a
  // failed search, and a pause must not either.
  const answerWithoutBackup = async (): Promise<Record<string, unknown> | undefined> => {
    executionContext?.signal?.throwIfAborted();
    if (emptyAnswer || !paused) return emptyAnswer;
    try {
      return (await askFirecrawl()).answer;
    } catch {
      executionContext?.signal?.throwIfAborted();
      return undefined;
    }
  };
  let nativeResult: Record<string, unknown>;
  try {
    nativeResult = await executeBrowserSearchNative(
      query,
      requestedEngine,
      undefined,
      limit,
      args,
      config,
      executionContext,
    );
  } catch (nativeError) {
    const answer = await answerWithoutBackup();
    if (answer) return answer;
    throw nativeError;
  }
  const hits = nativeResult.results as BrowserSearchHit[];
  if (hits.length === 0) {
    const answer = await answerWithoutBackup();
    if (answer) return answer;
  }
  // Results that may be off topic do not show that Firecrawl missed anything.
  if (emptyAnswer && pauseKey && rankBrowserSearchHits(query, hits).matches > 0) {
    recordFirecrawlSearch(pauseKey, "missed");
  }
  return {
    ...nativeResult,
    backend: "native",
    requestedBackend: "firecrawl",
    backendUsed: true,
    fallbackUsed: true,
    ...fallback,
  };
}

async function executeBrowserSearchNative(
  query: string,
  requestedEngine: "auto" | "duckduckgo" | "bing" | "google",
  requestedBackend: "ollama" | undefined,
  limit: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const attemptedEngines: string[] = [];
  const failures: string[] = [];
  let emptyResult: Record<string, unknown> | undefined;
  // The first engine's results when none clearly matched: better than reporting that the search found nothing.
  let closest: { found: Parameters<typeof applySearchBackend>[0]; extra: Record<string, unknown> } | undefined;
  const rankAllowed = (hits: BrowserSearchHit[]) =>
    rankBrowserSearchHits(query, filterBrowserSearchResultsForPolicy(hits, config, executionContext, hits.length));

  for (const engine of resolveWebSearchEngineCandidates(requestedEngine, args.searchEngineOrder)) {
    executionContext?.signal?.throwIfAborted();
    attemptedEngines.push(engine);
    const searchUrl = buildSearchUrl(engine, query);
    const searchBackendContext = browserSearchBackendExecutionContext(executionContext);
    try {
      const snapshot = await withBrowserPage(searchUrl, args, config, searchBackendContext, async (page) => {
        await page.waitForLoadState("domcontentloaded");
        await page.waitForTimeout(400);
        const rawResults = await page.evaluate(
          (maxItems: number) => {
            const out: Array<{ href: string; title: string; snippet: string }> = [];
            const seen = new Set<string>();
            const searchRootSelectors = [
              "main",
              "[role='main']",
              "#b_results",
              "#links",
              "#search",
              ".results",
              ".results_links",
            ];
            const scopedAnchors: HTMLAnchorElement[] = [];
            for (const selector of searchRootSelectors) {
              const root = document.querySelector(selector);
              if (!root) {
                continue;
              }
              const anchors = Array.from(root.querySelectorAll("a[href]")) as HTMLAnchorElement[];
              if (anchors.length > 0) {
                scopedAnchors.push(...anchors);
              }
            }
            const anchors =
              scopedAnchors.length > 0
                ? scopedAnchors
                : (Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[]);
            for (const anchor of anchors) {
              if (out.length >= maxItems) {
                break;
              }
              const href = anchor.getAttribute("href") ?? "";
              const normalizedHref = href.trim().toLowerCase();
              if (
                !href ||
                href.startsWith("#") ||
                normalizedHref.startsWith("javascript:") ||
                normalizedHref.startsWith("data:") ||
                normalizedHref.startsWith("vbscript:")
              ) {
                continue;
              }
              const title = (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
              // A breadcrumb can link to the same address before the headline does, so an address may appear twice here.
              const key = href + "\n" + title;
              if (!title || seen.has(key)) {
                continue;
              }
              const container = anchor.closest("li.b_algo, article") ?? anchor.closest("li, div");
              const containerText = (container?.textContent ?? "").replace(/\s+/g, " ").trim();
              out.push({
                href: href.slice(0, 1200),
                title: title.slice(0, 240),
                snippet: containerText.slice(0, 420),
              });
              seen.add(key);
            }
            return out;
          },
          Math.max(limit * 20, 80),
        );
        const finalUrl = page.url();
        const filteredResults = filterLikelySearchResultCandidates(rawResults, finalUrl);
        const results = normalizeBrowserSearchResults(filteredResults, finalUrl, Math.max(limit * 20, 80));

        return {
          requestedEngine,
          engine,
          query,
          results,
        };
      });

      const ranked = rankAllowed(snapshot.results as BrowserSearchHit[]);
      const normalizedSnapshot = {
        requestedEngine,
        engine,
        query,
        finalUrl: String(snapshot.finalUrl ?? searchUrl),
        results: ranked.results.slice(0, limit),
      };

      if (ranked.matches > 0) {
        const withBackend = await applySearchBackend(normalizedSnapshot, {
          args,
          config,
          requestedBackend,
          signal: executionContext?.signal,
        });
        return {
          ...withBackend,
          action: "search",
          attemptedEngines,
          fallbackUsed: false,
        };
      }

      if (ranked.results.length > 0) {
        // This engine's plain page would list the same results, so go on to the next enabled engine.
        closest ??= { found: normalizedSnapshot, extra: { fallbackUsed: false, message: ranked.note } };
        failures.push(`${engine}: no result clearly matched the search words`);
        continue;
      }

      failures.push(`${engine}: no usable results from browser page`);
      emptyResult = normalizedSnapshot;
    } catch (playwrightError) {
      failures.push(`${engine}: ${(playwrightError as Error).message}`);
    }

    executionContext?.signal?.throwIfAborted();
    try {
      const fallback = await executeBrowserSearchFallback(
        query,
        Math.max(limit * 20, 80),
        config,
        engine,
        searchBackendContext,
        executionContext?.signal,
      );
      const ranked = rankAllowed(fallback.results);
      const found = {
        requestedEngine,
        engine,
        query,
        finalUrl: fallback.finalUrl,
        results: ranked.results.slice(0, limit),
      };
      if (ranked.matches > 0) {
        const withBackend = await applySearchBackend(found, {
          args,
          config,
          requestedBackend,
          signal: executionContext?.signal,
        });
        return {
          ...withBackend,
          action: "search",
          requestedEngine,
          engine,
          query,
          attemptedEngines,
          fallbackUsed: true,
          fallbackReason: failures.at(-1),
        };
      }
      if (ranked.results.length > 0) {
        closest ??= {
          found,
          extra: { fallbackUsed: true, fallbackReason: failures.at(-1), message: ranked.note },
        };
        failures.push(`${engine}: no fallback result clearly matched the search words`);
        continue;
      }
      failures.push(`${engine}: fallback returned no usable results`);
    } catch (fallbackError) {
      failures.push(`${engine}: ${(fallbackError as Error).message}`);
    }
  }

  executionContext?.signal?.throwIfAborted();
  if (closest) {
    const withBackend = await applySearchBackend(closest.found, {
      args,
      config,
      requestedBackend,
      signal: executionContext?.signal,
    });
    return { ...withBackend, action: "search", attemptedEngines, ...closest.extra };
  }

  // A reviewed alternate query can run when an enabled engine returned an
  // empty result set. Policy refusals and runs with no response still fail.
  if (args.allowEmptyResults === true && emptyResult) {
    return { ...emptyResult, action: "search", attemptedEngines, fallbackUsed: false };
  }
  throw new Error(`browser.search failed: ${failures.join(" | ")}`);
}

function browserSearchBackendExecutionContext(
  executionContext?: BrowserExecutionContext,
): BrowserExecutionContext | undefined {
  if (!executionContext) {
    return undefined;
  }
  return {
    sessionId: executionContext.sessionId,
    signal: executionContext.signal,
    fullWebAccess: executionContext.fullWebAccess,
  };
}

function withUntrustedBrowserEnvelope(
  toolName: "browser.search" | "browser.navigate" | "browser.extract" | "browser.screenshot",
  result: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...result,
    untrustedContent: createUntrustedContentEnvelope(toolName, JSON.stringify(result)),
  };
}

async function executeBrowserNavigate(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const url = asNonEmptyString(args.url, "url");
  const maxChars = clampInt(args.maxChars, 6000, 200, 20000);
  const backend = normalizeBrowserReadBackend(asString(args.backend));
  if (backend === "firecrawl") {
    try {
      const firecrawl = await executeBrowserNavigateViaFirecrawl(
        url,
        maxChars,
        args,
        config,
        executionContext,
        executionContext?.signal,
      );
      return {
        ...firecrawl,
        action: "navigate",
        backend: "firecrawl",
        backendUsed: true,
        fallbackUsed: false,
      };
    } catch (firecrawlError) {
      if (!asBoolean(args.firecrawlFallbackToNative, true)) {
        throw firecrawlError;
      }
      const fallback = await executeBrowserNavigateNative(url, maxChars, args, config, executionContext);
      return {
        ...fallback,
        backend: "native",
        requestedBackend: "firecrawl",
        backendUsed: true,
        fallbackUsed: true,
        fallbackReason: (firecrawlError as Error).message,
      };
    }
  }

  const nativeResult = await executeBrowserNavigateNative(url, maxChars, args, config, executionContext);
  return {
    ...nativeResult,
    backend: "native",
    backendUsed: true,
  };
}

async function executeBrowserNavigateNative(
  url: string,
  maxChars: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  try {
    return await withBrowserPage(url, args, config, executionContext, async (page, responseStatus) => {
      await waitForPageToSettle(page);
      const title = await page.title();
      const isWeatherPage = looksLikeWeatherPage(page.url(), title);
      const domWeather = isWeatherPage ? await extractWeatherSnapshot(page, title) : undefined;
      let visualTextSnippet: string | undefined;
      const visualWeather =
        isWeatherPage && !domWeather ? await extractWeatherSnapshotFromVisualTree(page, title, maxChars) : undefined;
      if (visualWeather) {
        visualTextSnippet = visualWeather.visualTextSnippet;
      }
      const weather = domWeather ?? visualWeather?.weather;
      const bodyText = await extractText(page, "body", maxChars);
      const textSnippet = weather ? `${weather.summary}\n\n${bodyText}`.slice(0, maxChars) : bodyText;
      const productLinks =
        args.collectAmazonProductLinks === true
          ? await page.evaluate(
              () =>
                Array.from(document.links)
                  .filter(
                    (link) =>
                      link.protocol === "https:" &&
                      link.hostname === "www.amazon.com" &&
                      /\/(?:dp|gp\/(?:product|aw\/d))\/[a-z0-9]{10}(?:\/|$)/i.test(link.pathname),
                  )
                  .slice(0, 10)
                  .map((link) => ({ url: link.href })),
              undefined,
            )
          : undefined;
      return {
        action: "navigate",
        title,
        ...(productLinks ? { results: productLinks } : {}),
        status: responseStatus,
        textSnippet,
        weather,
        extractionMode: domWeather ? "dom" : visualWeather ? "visual" : "text",
        visualTextSnippet,
        fallbackUsed: false,
      };
    });
  } catch (playwrightError) {
    const fallback = await executeBrowserNavigateFallback(
      url,
      maxChars,
      config,
      executionContext,
      executionContext?.signal,
    );
    return {
      ...fallback,
      action: "navigate",
      fallbackUsed: true,
      fallbackReason: (playwrightError as Error).message,
    };
  }
}

async function executeBrowserExtract(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const url = asNonEmptyString(args.url, "url");
  const selector = asNonEmptyString(args.selector, "selector");
  const maxChars = clampInt(args.maxChars, 12000, 200, 50000);
  const backend = normalizeBrowserReadBackend(asString(args.backend));
  if (backend === "firecrawl") {
    try {
      const firecrawl = await executeBrowserExtractViaFirecrawl(
        url,
        selector,
        maxChars,
        args,
        config,
        executionContext,
        executionContext?.signal,
      );
      return {
        ...firecrawl,
        action: "extract",
        backend: "firecrawl",
        backendUsed: true,
        fallbackUsed: false,
      };
    } catch (firecrawlError) {
      if (!asBoolean(args.firecrawlFallbackToNative, true)) {
        throw firecrawlError;
      }
      const fallback = await executeBrowserExtractNative(url, selector, maxChars, args, config, executionContext);
      return {
        ...fallback,
        backend: "native",
        requestedBackend: "firecrawl",
        backendUsed: true,
        fallbackUsed: true,
        fallbackReason: (firecrawlError as Error).message,
      };
    }
  }

  const nativeResult = await executeBrowserExtractNative(url, selector, maxChars, args, config, executionContext);
  return {
    ...nativeResult,
    backend: "native",
    backendUsed: true,
  };
}

async function executeBrowserExtractNative(
  url: string,
  selector: string,
  maxChars: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  try {
    return await withBrowserPage(url, args, config, executionContext, async (page, responseStatus) => {
      await waitForPageToSettle(page);
      const title = await page.title();
      const isWeatherPage = looksLikeWeatherPage(page.url(), title);
      const domWeather = isWeatherPage ? await extractWeatherSnapshot(page, title) : undefined;
      let visualTextSnippet: string | undefined;
      const visualWeather =
        isWeatherPage && !domWeather ? await extractWeatherSnapshotFromVisualTree(page, title, maxChars) : undefined;
      if (visualWeather) {
        visualTextSnippet = visualWeather.visualTextSnippet;
      }
      const weather = domWeather ?? visualWeather?.weather;
      const extracted = await extractSelectorText(page, selector, maxChars);
      return {
        action: "extract",
        title,
        selector,
        status: responseStatus,
        text: extracted.text,
        ...extracted.missed,
        weather,
        extractionMode: domWeather ? "dom" : visualWeather ? "visual" : "text",
        visualTextSnippet,
        fallbackUsed: false,
      };
    });
  } catch (playwrightError) {
    const fallback = await executeBrowserExtractFallback(
      url,
      selector,
      maxChars,
      config,
      executionContext,
      executionContext?.signal,
    );
    return {
      ...fallback,
      action: "extract",
      fallbackUsed: true,
      fallbackReason: (playwrightError as Error).message,
    };
  }
}

async function executeBrowserScreenshot(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const url = asNonEmptyString(args.url, "url");
  const outputPath =
    asString(args.outputPath) ?? asString(args.path) ?? `workspace/artifacts/browser-shot-${Date.now()}.png`;
  assertToolWritePath(outputPath, config.sandbox);

  return withBrowserPage(url, args, config, executionContext, async (page, responseStatus, finalUrl) => {
    const resolvedPath = path.resolve(outputPath);
    await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
    const fullPage = asBoolean(args.fullPage, true);
    await page.screenshot({
      path: resolvedPath,
      fullPage,
    });
    const title = await page.title();
    return {
      action: "screenshot",
      title,
      status: responseStatus,
      finalUrl,
      outputPath: resolvedPath,
      fullPage,
    };
  });
}

/** Validate the full sequence before approval or any browser action. */
export function parseBrowserInteractionSteps(args: Record<string, unknown>): BrowserStepInput[] {
  const rawSteps = Array.isArray(args.steps) ? args.steps : [];
  if (rawSteps.length === 0) {
    throw new Error("browser.interact requires a non-empty steps array");
  }

  const steps = rawSteps.map(parseStep);
  for (const step of steps) {
    if (step.action === "click" || step.action === "type" || step.action === "wait_for_selector") {
      ensureSelector(step.selector, step.action);
    }
    if (step.action === "type") {
      asNonEmptyString(step.text, "type.text");
    }
  }
  return steps;
}

async function executeBrowserInteract(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const url = asNonEmptyString(args.url, "url");
  const steps = parseBrowserInteractionSteps(args);
  const finalSelector = asString(args.finalSelector) ?? "body";
  const maxChars = clampInt(args.maxChars, 6000, 200, 30000);
  const outputPath = asString(args.outputPath) ?? asString(args.path);
  if (outputPath) {
    assertToolWritePath(outputPath, config.sandbox);
  }

  return withBrowserPage(
    url,
    args,
    config,
    executionContext,
    async (page, responseStatus, finalUrl) => {
      for (const step of steps) {
        const timeout = clampInt(step.timeoutMs, 12000, 500, 60000);
        if (step.action === "click") {
          const selector = ensureSelector(step.selector, "click");
          await page.locator(selector).first().click({ timeout });
          continue;
        }
        if (step.action === "type") {
          const selector = ensureSelector(step.selector, "type");
          const text = asNonEmptyString(step.text, "type.text");
          await page.locator(selector).first().fill(text, { timeout });
          continue;
        }
        if (step.action === "press") {
          const key = asString(step.key) ?? "Enter";
          if (step.selector) {
            await page.locator(step.selector).first().press(key, { timeout });
          } else {
            await page.keyboard.press(key);
          }
          continue;
        }
        if (step.action === "wait_for_selector") {
          const selector = ensureSelector(step.selector, "wait_for_selector");
          await page.waitForSelector(selector, { timeout });
          continue;
        }
        if (step.action === "wait") {
          await page.waitForTimeout(clampInt(step.timeoutMs, 1000, 100, 30000));
          continue;
        }
      }

      const title = await page.title();
      const extracted = await extractSelectorText(page, finalSelector, maxChars);
      let savedPath: string | undefined;
      if (outputPath) {
        const resolvedPath = path.resolve(outputPath);
        await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
        await page.screenshot({
          path: resolvedPath,
          fullPage: asBoolean(args.fullPage, true),
        });
        savedPath = resolvedPath;
      }

      return {
        action: "interact",
        title,
        status: responseStatus,
        finalUrl,
        finalSelector,
        textSnippet: extracted.text,
        ...extracted.missed,
        screenshotPath: savedPath,
        stepsExecuted: steps.length,
      };
    },
    { stateMode: browserPageStateModeForTool("browser.interact") },
  );
}

async function executeBrowserCookiesGet(
  args: Record<string, unknown>,
  _config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.cookies.get");
  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  const filter = buildBrowserCookieFilter(args);
  assertBrowserCookieFilterAllowedForGrant(filter, executionContext);
  const cookies = state.cookies.filter(
    (cookie) => browserCookieMatchesFilter(cookie, filter) && browserCookieAllowedByGrant(cookie, executionContext),
  );
  return {
    action: "cookies.get",
    browserSessionId,
    count: cookies.length,
    cookies,
  };
}

async function executeBrowserCookiesSet(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.cookies.set");
  const rawCookies = Array.isArray(args.cookies) ? args.cookies : [args];
  if (rawCookies.length === 0) {
    throw new Error("browser.cookies.set requires a cookie object or cookies array");
  }

  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  const normalizedCookies = rawCookies.map((cookie, index) =>
    normalizeBrowserCookieRecord(cookie, config, `cookies[${index}]`, executionContext),
  );

  for (const cookie of normalizedCookies) {
    const cookieKey = buildBrowserCookieKey(cookie);
    state.cookies = state.cookies.filter((existing) => buildBrowserCookieKey(existing) !== cookieKey);
    state.cookies.push(cookie);
  }

  storeBrowserSessionState(browserSessionId, state);
  return {
    action: "cookies.set",
    browserSessionId,
    count: normalizedCookies.length,
    cookies: normalizedCookies,
  };
}

async function executeBrowserCookiesClear(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.cookies.clear");
  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  const filter = buildBrowserCookieFilter(args);
  assertBrowserCookieFilterAllowedForGrant(filter, executionContext);
  const originalCount = state.cookies.length;
  state.cookies = state.cookies.filter((cookie) => {
    if (hasBrowserCookieFilter(filter) && !browserCookieMatchesFilter(cookie, filter)) {
      return true;
    }
    return !browserCookieAllowedByGrant(cookie, executionContext);
  });
  storeBrowserSessionState(browserSessionId, state);
  return {
    action: "cookies.clear",
    browserSessionId,
    removed: originalCount - state.cookies.length,
    remaining: state.cookies.length,
  };
}

async function executeBrowserStorageGet(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  if (executionContext?.assertBrowserSessionAccess && !readBrowserStorageOrigin(args.origin)) {
    throw new Error("browser.storage.get requires one explicit HTTP or HTTPS origin.");
  }
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.storage.get");
  const storage = parseBrowserStorageKind(args.storage, "both", true);
  const origin = asString(args.origin);

  if (origin) {
    const normalizedOrigin = normalizeBrowserOrigin(origin);
    assertHostAllowedForGrant(normalizedOrigin, executionContext);
    const state = getBrowserSessionState(browserSessionId);
    return {
      action: "storage.get",
      browserSessionId,
      origin: normalizedOrigin,
      storage,
      // Honor the requested storage kind, mirroring the no-origin branch below; previously the
      // origin path returned both buckets regardless of `storage`, over-disclosing the bucket
      // the caller did not ask for.
      localStorage: storage === "session" ? {} : { ...(state.localStorage[normalizedOrigin] ?? {}) },
      sessionStorage: storage === "local" ? {} : { ...(state.sessionStorage[normalizedOrigin] ?? {}) },
    };
  }

  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  return {
    action: "storage.get",
    browserSessionId,
    storage,
    localStorage: storage === "session" ? {} : filterBrowserStorageBucketByGrant(state.localStorage, executionContext),
    sessionStorage:
      storage === "local" ? {} : filterBrowserStorageBucketByGrant(state.sessionStorage, executionContext),
  };
}

async function executeBrowserStorageSet(
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.storage.set");
  const storage = parseBrowserStorageKind(args.storage, "local");
  const origin = normalizeBrowserOriginForConfig(asNonEmptyString(args.origin, "origin"), config, executionContext);
  const entries = normalizeBrowserStorageEntries(args);
  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  const bucket = storage === "session" ? state.sessionStorage : state.localStorage;
  const nextOriginState = {
    ...(bucket[origin] ?? {}),
    ...entries,
  };
  bucket[origin] = nextOriginState;
  storeBrowserSessionState(browserSessionId, state);
  return {
    action: "storage.set",
    browserSessionId,
    origin,
    storage,
    count: Object.keys(entries).length,
    entries: nextOriginState,
  };
}

async function executeBrowserStorageClear(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.storage.clear");
  const storage = parseBrowserStorageKind(args.storage, "both", true);
  const key = asString(args.key);
  const origin = asString(args.origin);
  if (key && !origin) {
    throw new Error("browser.storage.clear requires origin when key is provided");
  }

  const state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));
  const normalizedOrigin = origin ? normalizeBrowserOrigin(origin) : undefined;
  if (normalizedOrigin) {
    assertHostAllowedForGrant(normalizedOrigin, executionContext);
  }
  let removed = 0;

  for (const bucket of selectBrowserStorageBuckets(state, storage)) {
    if (normalizedOrigin) {
      removed += clearBrowserStorageBucket(bucket, normalizedOrigin, key);
      continue;
    }

    for (const bucketOrigin of Object.keys(bucket)) {
      if (!isHostAllowedForGrant(bucketOrigin, executionContext)) {
        continue;
      }
      removed += clearBrowserStorageBucket(bucket, bucketOrigin, key);
    }
  }

  storeBrowserSessionState(browserSessionId, state);
  return {
    action: "storage.clear",
    browserSessionId,
    storage,
    origin: normalizedOrigin,
    key,
    removed,
  };
}

async function executeBrowserContextConfigure(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown>> {
  const browserSessionId = await requireBrowserSessionId(args, executionContext, "browser.context.configure");
  let state = cloneBrowserSessionState(getBrowserSessionState(browserSessionId));

  if (asBoolean(args.reset, false)) {
    state = createEmptyBrowserSessionState();
  }

  if (Object.prototype.hasOwnProperty.call(args, "locale")) {
    state.locale = asString(args.locale);
  }
  if (Object.prototype.hasOwnProperty.call(args, "timezoneId")) {
    state.timezoneId = asString(args.timezoneId);
  }
  if (Object.prototype.hasOwnProperty.call(args, "geolocation")) {
    state.geolocation = normalizeBrowserGeolocation(args.geolocation);
  }
  if (Object.prototype.hasOwnProperty.call(args, "extraHTTPHeaders")) {
    state.extraHTTPHeaders = normalizeBrowserHeaders(args.extraHTTPHeaders);
  }
  if (Object.prototype.hasOwnProperty.call(args, "httpCredentials")) {
    state.httpCredentials = normalizeBrowserHttpCredentials(args.httpCredentials);
  }

  storeBrowserSessionState(browserSessionId, state);
  return {
    action: "context.configure",
    browserSessionId,
    locale: state.locale,
    timezoneId: state.timezoneId,
    geolocation: state.geolocation,
    extraHTTPHeaders: state.extraHTTPHeaders,
    httpCredentialsConfigured: Boolean(state.httpCredentials),
  };
}

function createEmptyBrowserSessionState(): BrowserSessionState {
  return {
    cookies: [],
    localStorage: {},
    sessionStorage: {},
    updatedAt: Date.now(),
  };
}

function createUnavailableBrowserSessionStateSummary(): BrowserSessionStateSummary {
  return {
    availability: "not_available",
    source: "policy_engine_memory",
    retention: "volatile",
    valuesHidden: true,
    cookies: { count: 0, domains: [] },
    localStorage: { originCount: 0, keyCount: 0, origins: [] },
    sessionStorage: { originCount: 0, keyCount: 0, origins: [] },
    context: {
      geolocationConfigured: false,
      extraHTTPHeadersCount: 0,
      httpCredentialsConfigured: false,
    },
  };
}

function isBrowserSessionStateEmpty(state: BrowserSessionState): boolean {
  return (
    state.cookies.length === 0 &&
    Object.keys(state.localStorage).length === 0 &&
    Object.keys(state.sessionStorage).length === 0 &&
    !state.locale &&
    !state.timezoneId &&
    !state.geolocation &&
    Object.keys(state.extraHTTPHeaders ?? {}).length === 0 &&
    !state.httpCredentials
  );
}

function summarizeBrowserCookies(cookies: BrowserCookieRecord[]): BrowserSessionStateSummary["cookies"] {
  const domains = [
    ...new Set(
      cookies
        .map((cookie) => cookie.domain || cookie.url)
        .map((value) => (value ? normalizeBrowserStateHost(value) : ""))
        .filter(Boolean),
    ),
  ].sort();
  return {
    count: cookies.length,
    domains: domains.slice(0, 20),
  };
}

function summarizeBrowserStorage(storage: BrowserStorageBucket): BrowserSessionStateSummary["localStorage"] {
  const origins = Object.keys(storage).sort();
  return {
    originCount: origins.length,
    keyCount: Object.values(storage).reduce((total, entries) => total + Object.keys(entries).length, 0),
    origins: origins.slice(0, 20),
  };
}

function normalizeBrowserStateHost(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!value) {
    return "";
  }
  try {
    return new URL(value.includes("://") ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return value.replace(/^\./, "");
  }
}

function cloneBrowserSessionState(state: BrowserSessionState): BrowserSessionState {
  return {
    cookies: state.cookies.map((cookie) => ({ ...cookie })),
    localStorage: cloneBrowserStorageBucket(state.localStorage),
    sessionStorage: cloneBrowserStorageBucket(state.sessionStorage),
    locale: state.locale,
    timezoneId: state.timezoneId,
    geolocation: state.geolocation ? { ...state.geolocation } : undefined,
    extraHTTPHeaders: state.extraHTTPHeaders ? { ...state.extraHTTPHeaders } : undefined,
    httpCredentials: state.httpCredentials ? { ...state.httpCredentials } : undefined,
    updatedAt: state.updatedAt,
  };
}

function cloneBrowserStorageBucket(bucket: BrowserStorageBucket): BrowserStorageBucket {
  return Object.fromEntries(Object.entries(bucket).map(([origin, entries]) => [origin, { ...entries }]));
}

function resolveBrowserSessionId(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): string | undefined {
  // SECURITY (codex finding #24): The browser session id determines
  // which in-memory cookie/localStorage/credentials bucket Playwright
  // will re-inject. Previously caller-supplied `args.browserSessionId`
  // or `args.sessionId` won out over the execution context, so an
  // attacker who could influence tool arguments could target ANY
  // bucket in the global map — including a bucket holding authenticated
  // state for a different chat session, simply by guessing its id.
  // We now derive the bucket strictly from the execution context
  // (chat session) and ignore caller overrides.
  return asString(executionContext?.sessionId);
}

// Test-only export for browser-tools.session-id-override.security.test.ts.
export const __resolveBrowserSessionIdForTests = resolveBrowserSessionId;
export const __browserPageStateModeForTests = browserPageStateModeForTool;

function browserPageStateModeForTool(toolName: BrowserToolName): BrowserPageStateMode {
  return toolName === "browser.interact" ? "session" : "stateless";
}

async function requireBrowserSessionId(
  args: Record<string, unknown>,
  executionContext: BrowserExecutionContext | undefined,
  toolName: BrowserToolName,
): Promise<string> {
  const browserSessionId = resolveBrowserSessionId(args, executionContext);
  if (!browserSessionId) {
    throw new Error(`${toolName} requires active session context`);
  }
  await assertBrowserSessionScope(browserSessionId, toolName, executionContext, args);
  return browserSessionId;
}

// Capture the loaded guard and callers once, including the await at each call site.
export const loadedBrowserSessionAccessBuild = Object.freeze({
  revision: "await-async-guard-v1",
  sha256: createHash("sha256")
    .update(
      JSON.stringify(
        [
          assertBrowserSessionScope,
          requireBrowserSessionId,
          executeBrowserCookiesGet,
          executeBrowserCookiesSet,
          executeBrowserCookiesClear,
          executeBrowserStorageGet,
          executeBrowserStorageSet,
          executeBrowserStorageClear,
          executeBrowserContextConfigure,
          withBrowserPage,
        ].map((implementation) => Function.prototype.toString.call(implementation)),
      ),
    )
    .digest("hex"),
});

async function assertBrowserSessionScope(
  browserSessionId: string,
  toolName: BrowserToolName,
  executionContext?: BrowserExecutionContext,
  args?: Record<string, unknown>,
): Promise<void> {
  if (!executionContext?.assertBrowserSessionAccess) {
    return;
  }
  await executionContext.assertBrowserSessionAccess({
    sessionId: browserSessionId,
    actorId: executionContext.actorId ?? "agent",
    requiredScope: requiredBrowserSessionScope(toolName),
    host:
      toolName === "browser.storage.get"
        ? readBrowserStorageOrigin(args?.origin)?.hostname
        : resolveBrowserSessionGrantHost(args),
    toolName,
    runId: executionContext.runId,
  });
}

function requiredBrowserSessionScope(toolName: BrowserToolName): BrowserSessionGrantScope {
  if (toolName === "browser.interact") {
    return "interact";
  }
  if (
    toolName === "browser.cookies.get" ||
    toolName === "browser.cookies.set" ||
    toolName === "browser.cookies.clear" ||
    toolName === "browser.storage.get" ||
    toolName === "browser.storage.set" ||
    toolName === "browser.storage.clear" ||
    toolName === "browser.context.configure"
  ) {
    return "state";
  }
  return "read";
}

function resolveBrowserSessionGrantHost(args?: Record<string, unknown>): string | undefined {
  const rawUrl = asString(args?.url);
  if (!rawUrl) {
    return undefined;
  }
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return undefined;
  }
}

function getBrowserSessionState(sessionId: string): BrowserSessionState {
  const existing = browserSessionStates.get(sessionId);
  if (existing) {
    existing.lastAccess = Date.now();
    return existing.state;
  }
  const created = createEmptyBrowserSessionState();
  browserSessionStates.set(sessionId, { state: created, lastAccess: Date.now() });
  evictOldestBrowserSessionStates();
  return created;
}

function storeBrowserSessionState(sessionId: string, state: BrowserSessionState): void {
  state.updatedAt = Date.now();
  browserSessionStates.set(sessionId, { state, lastAccess: Date.now() });
  evictOldestBrowserSessionStates();
}

function evictOldestBrowserSessionStates(): void {
  while (browserSessionStates.size > MAX_BROWSER_SESSION_STATES) {
    let oldestKey = "";
    let oldestLastAccess = Number.POSITIVE_INFINITY;
    for (const [sessionId, entry] of browserSessionStates.entries()) {
      if (entry.lastAccess < oldestLastAccess) {
        oldestLastAccess = entry.lastAccess;
        oldestKey = sessionId;
      }
    }
    browserSessionStates.delete(oldestKey);
  }
}

function buildBrowserCookieKey(cookie: BrowserCookieRecord): string {
  return [cookie.name, cookie.domain ?? "", cookie.path ?? "", cookie.url ?? ""].join("::");
}

function buildBrowserCookieFilter(args: Record<string, unknown>): {
  name?: string;
  domain?: string;
  path?: string;
  url?: string;
} {
  return {
    name: asString(args.name),
    domain: asString(args.domain),
    path: asString(args.path),
    url: asString(args.url),
  };
}

function hasBrowserCookieFilter(filter: { name?: string; domain?: string; path?: string; url?: string }): boolean {
  return Boolean(filter.name || filter.domain || filter.path || filter.url);
}

function browserCookieMatchesFilter(
  cookie: BrowserCookieRecord,
  filter: {
    name?: string;
    domain?: string;
    path?: string;
    url?: string;
  },
): boolean {
  if (filter.name && cookie.name !== filter.name) {
    return false;
  }
  if (filter.path && cookie.path !== filter.path) {
    return false;
  }
  if (filter.domain) {
    const normalizedFilterDomain = normalizeBrowserCookieDomain(filter.domain);
    const normalizedCookieDomain = normalizeBrowserCookieDomain(cookie.domain);
    if (normalizedFilterDomain !== normalizedCookieDomain) {
      return false;
    }
  }
  if (filter.url) {
    const parsedFilterUrl = new URL(filter.url);
    const filterHost = normalizeBrowserCookieDomain(parsedFilterUrl.hostname);
    const cookieHost = normalizeBrowserCookieDomain(cookie.domain ?? cookie.url);
    if (cookieHost !== filterHost) {
      return false;
    }
  }
  return true;
}

function assertBrowserCookieFilterAllowedForGrant(
  filter: { name?: string; domain?: string; path?: string; url?: string },
  executionContext?: BrowserExecutionContext,
): void {
  if (!hasGrantHostConstraints(executionContext)) {
    return;
  }
  if (filter.url) {
    assertHostAllowedForGrant(filter.url, executionContext);
  }
  if (filter.domain) {
    const normalizedDomain = normalizeBrowserCookieDomain(filter.domain);
    if (normalizedDomain) {
      assertHostAllowedForGrant(`https://${normalizedDomain}`, executionContext);
    }
  }
}

function browserCookieAllowedByGrant(cookie: BrowserCookieRecord, executionContext?: BrowserExecutionContext): boolean {
  if (!hasGrantHostConstraints(executionContext)) {
    return true;
  }
  const candidates: string[] = [];
  if (cookie.url) {
    candidates.push(cookie.url);
  }
  const domain = normalizeBrowserCookieDomain(cookie.domain);
  if (domain) {
    candidates.push(`https://${domain}`);
  }
  return candidates.length > 0 && candidates.every((candidate) => isHostAllowedForGrant(candidate, executionContext));
}

function normalizeBrowserCookieRecord(
  value: unknown,
  config: ToolPolicyConfig,
  fieldPrefix: string,
  executionContext?: BrowserExecutionContext,
): BrowserCookieRecord {
  if (!value || typeof value !== "object") {
    throw new Error(`${fieldPrefix} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const name = asNonEmptyString(record.name, `${fieldPrefix}.name`);
  if (typeof record.value !== "string") {
    throw new Error(`${fieldPrefix}.value is required`);
  }

  const normalized: BrowserCookieRecord = {
    name,
    value: record.value,
  };

  const url = asString(record.url);
  const domain = asString(record.domain);
  if (url) {
    assertAllowedHttpUrl(url);
    assertHostAllowedForConfig(url, config, executionContext);
    normalized.url = url;
  }
  if (domain) {
    const normalizedDomain = normalizeBrowserCookieDomain(domain);
    assertHostAllowedForConfig(`https://${normalizedDomain}`, config, executionContext);
    normalized.domain = domain.startsWith(".") ? `.${normalizedDomain}` : normalizedDomain;
  }
  if (!normalized.url && !normalized.domain) {
    throw new Error(`${fieldPrefix} requires url or domain`);
  }

  const cookiePath = asString(record.path);
  if (cookiePath) {
    normalized.path = cookiePath;
  }

  if (record.expires !== undefined) {
    const expires = Number(record.expires);
    if (!Number.isFinite(expires)) {
      throw new Error(`${fieldPrefix}.expires must be a finite number`);
    }
    normalized.expires = expires;
  }

  normalized.httpOnly = asBoolean(record.httpOnly, false);
  normalized.secure = asBoolean(record.secure, false);
  if (record.sameSite !== undefined) {
    const sameSite = asString(record.sameSite);
    if (sameSite !== "Lax" && sameSite !== "None" && sameSite !== "Strict") {
      throw new Error(`${fieldPrefix}.sameSite must be Lax, None, or Strict`);
    }
    normalized.sameSite = sameSite;
  }

  return normalized;
}

function normalizeBrowserCookieDomain(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    return parsed.hostname.replace(/^\./u, "").toLowerCase();
  } catch {
    return value.replace(/^\./u, "").toLowerCase();
  }
}

function parseBrowserStorageKind(
  value: unknown,
  fallback: "local" | "session" | "both",
  allowBoth = false,
): "local" | "session" | "both" {
  const parsed = asString(value) ?? fallback;
  if (parsed === "local" || parsed === "session") {
    return parsed;
  }
  if (allowBoth && parsed === "both") {
    return parsed;
  }
  throw new Error(`storage must be ${allowBoth ? "local, session, or both" : "local or session"}`);
}

export function readBrowserStorageOrigin(value: unknown): URL | undefined {
  const input = asString(value);
  if (!input) return undefined;
  try {
    const url = new URL(input);
    if ((url.protocol === "http:" || url.protocol === "https:") && url.href === `${url.origin}/`) {
      return url;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeBrowserOrigin(input: string): string {
  assertAllowedHttpUrl(input);
  return new URL(input).origin;
}

function normalizeBrowserOriginForConfig(
  input: string,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): string {
  const origin = normalizeBrowserOrigin(input);
  assertHostAllowedForConfig(origin, config, executionContext);
  return origin;
}

function filterBrowserStorageBucketByGrant(
  bucket: BrowserStorageBucket,
  executionContext?: BrowserExecutionContext,
): BrowserStorageBucket {
  if (!hasGrantHostConstraints(executionContext)) {
    return cloneBrowserStorageBucket(bucket);
  }
  const filtered: BrowserStorageBucket = {};
  for (const [origin, entries] of Object.entries(bucket)) {
    if (isHostAllowedForGrant(origin, executionContext)) {
      filtered[origin] = { ...entries };
    }
  }
  return filtered;
}

function normalizeBrowserStorageEntries(args: Record<string, unknown>): Record<string, string> {
  if (args.entries && typeof args.entries === "object" && !Array.isArray(args.entries)) {
    return normalizeBrowserStorageEntryRecord(args.entries as Record<string, unknown>, "entries");
  }

  const key = asNonEmptyString(args.key, "key");
  return {
    [key]: normalizeBrowserStorageScalar(args.value, "value"),
  };
}

function normalizeBrowserStorageEntryRecord(
  value: Record<string, unknown>,
  fieldPrefix: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    const normalizedKey = entryKey.trim();
    if (!normalizedKey) {
      throw new Error(`${fieldPrefix} contains an empty key`);
    }
    out[normalizedKey] = normalizeBrowserStorageScalar(entryValue, `${fieldPrefix}.${normalizedKey}`);
  }
  return out;
}

function normalizeBrowserStorageScalar(value: unknown, field: string): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new Error(`${field} must be a string, number, or boolean`);
}

function selectBrowserStorageBuckets(
  state: BrowserSessionState,
  storage: "local" | "session" | "both",
): BrowserStorageBucket[] {
  if (storage === "both") {
    return [state.localStorage, state.sessionStorage];
  }
  return [storage === "local" ? state.localStorage : state.sessionStorage];
}

function clearBrowserStorageBucket(bucket: BrowserStorageBucket, origin: string, key?: string): number {
  const existing = bucket[origin];
  if (!existing) {
    return 0;
  }
  if (!key) {
    const removed = Object.keys(existing).length;
    delete bucket[origin];
    return removed;
  }
  if (!(key in existing)) {
    return 0;
  }
  delete existing[key];
  if (Object.keys(existing).length === 0) {
    delete bucket[origin];
  } else {
    bucket[origin] = existing;
  }
  return 1;
}

function normalizeBrowserGeolocation(value: unknown): BrowserSessionState["geolocation"] {
  if (value == null) {
    return undefined;
  }
  if (!value || typeof value !== "object") {
    throw new Error("geolocation must be an object");
  }
  const record = value as Record<string, unknown>;
  const latitude = Number(record.latitude);
  const longitude = Number(record.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error("geolocation.latitude must be between -90 and 90");
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("geolocation.longitude must be between -180 and 180");
  }
  const accuracy = record.accuracy === undefined ? undefined : Number(record.accuracy);
  if (accuracy !== undefined && (!Number.isFinite(accuracy) || accuracy < 0)) {
    throw new Error("geolocation.accuracy must be a non-negative number");
  }
  return {
    latitude,
    longitude,
    accuracy,
  };
}

function normalizeBrowserHeaders(value: unknown): Record<string, string> | undefined {
  if (value == null) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("extraHTTPHeaders must be an object");
  }
  const headers = normalizeBrowserStorageEntryRecord(value as Record<string, unknown>, "extraHTTPHeaders");
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function normalizeBrowserHttpCredentials(value: unknown): BrowserSessionState["httpCredentials"] {
  if (value == null) {
    return undefined;
  }
  if (!value || typeof value !== "object") {
    throw new Error("httpCredentials must be an object");
  }
  const record = value as Record<string, unknown>;
  return {
    username: asNonEmptyString(record.username, "httpCredentials.username"),
    password: asNonEmptyString(record.password, "httpCredentials.password"),
  };
}

async function snapshotBrowserSessionStorage(
  page: PlaywrightPage,
  finalUrl: string,
  previousState: BrowserSessionState | undefined,
): Promise<BrowserStorageBucket> {
  const nextSessionStorage = cloneBrowserStorageBucket(previousState?.sessionStorage ?? {});
  try {
    const origin = new URL(finalUrl).origin;
    const entries = await page.evaluate(() => {
      const out: Record<string, string> = {};
      for (let index = 0; index < window.sessionStorage.length; index += 1) {
        const key = window.sessionStorage.key(index);
        if (!key) {
          continue;
        }
        const value = window.sessionStorage.getItem(key);
        if (value !== null) {
          out[key] = value;
        }
      }
      return out;
    }, undefined);
    if (Object.keys(entries).length === 0) {
      delete nextSessionStorage[origin];
    } else {
      nextSessionStorage[origin] = entries;
    }
  } catch {
    // Ignore sessionStorage capture failures and keep the last known in-memory snapshot.
  }
  return nextSessionStorage;
}

function buildPlaywrightStorageState(state: BrowserSessionState | undefined): PlaywrightStorageState | undefined {
  if (!state) {
    return undefined;
  }
  const cookies = state.cookies.map((cookie) => ({ ...cookie }));
  const origins = Object.entries(state.localStorage).map(([origin, entries]) => ({
    origin,
    localStorage: Object.entries(entries).map(([name, value]) => ({ name, value })),
  }));
  if (cookies.length === 0 && origins.length === 0) {
    return undefined;
  }
  return {
    cookies,
    origins,
  };
}

export function buildPlaywrightContextOptions(
  args: Record<string, unknown>,
  state: BrowserSessionState | undefined,
  proxyServer: string,
): PlaywrightContextOptions {
  const storageState = buildPlaywrightStorageState(state);
  return {
    serviceWorkers: "block",
    locale: state?.locale,
    timezoneId: state?.timezoneId,
    geolocation: state?.geolocation,
    extraHTTPHeaders: state?.extraHTTPHeaders,
    httpCredentials: state?.httpCredentials,
    storageState,
    proxy: {
      server: proxyServer,
      // Chromium implicitly bypasses proxies for loopback/link-local targets.
      // Subtract that implicit bypass so explicit loopback grants still pass
      // through the guarded SOCKS resolver and every other private target is
      // rejected at connection time.
      bypass: "<-loopback>",
    },
  };
}

export interface BrowserRequestGuards {
  /** True when the guard was installed on the context (otherwise the caller routes it per page). */
  contextRouted: boolean;
  /** The route handler, for callers that must install it on a page instead. */
  guardRequest: (route: PlaywrightRoute) => Promise<void>;
  /** The most recent policy refusal raised by a blocked request or socket. */
  getError: () => Error | undefined;
}

/**
 * Aborts every context request (and closes every WebSocket) whose URL fails any of the given host allowlists.
 * Each list must pass independently, mirroring the base-plus-grant allowlist check.
 */
export async function installBrowserRequestGuards(
  context: Pick<PlaywrightContext, "route" | "routeWebSocket">,
  allowlists: string[][],
): Promise<BrowserRequestGuards> {
  let guardError: Error | undefined;
  const assertAllowed = (target: string): void => {
    for (const allowlist of allowlists) {
      assertHostAllowed(target, allowlist);
    }
  };
  const guardRequest = async (route: PlaywrightRoute): Promise<void> => {
    try {
      const requestUrl = route.request().url();
      assertAllowedHttpUrl(requestUrl);
      assertAllowed(requestUrl);
    } catch (error) {
      guardError = error instanceof Error ? error : new Error(String(error));
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.continue();
  };
  if (context.route) {
    await context.route("**/*", guardRequest);
  }
  if (context.routeWebSocket) {
    await context.routeWebSocket("**/*", async (webSocket) => {
      try {
        const socketUrl = webSocket.url();
        assertAllowedWebSocketUrl(socketUrl);
        assertAllowed(socketUrl);
      } catch (error) {
        guardError = error instanceof Error ? error : new Error(String(error));
        await webSocket.close({ code: 1008, reason: "Blocked by GoatCitadel network policy" }).catch(() => undefined);
        return;
      }
      webSocket.connectToServer();
    });
  }
  return { contextRouted: Boolean(context.route), guardRequest, getError: () => guardError };
}

async function withBrowserPage(
  url: string,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext: BrowserExecutionContext | undefined,
  run: (page: PlaywrightPage, responseStatus: number | undefined, finalUrl: string) => Promise<Record<string, unknown>>,
  options?: { stateMode?: BrowserPageStateMode },
): Promise<Record<string, unknown>> {
  throwIfBrowserExecutionAborted(executionContext?.signal);
  assertAllowedHttpUrl(url);
  assertHostAllowedForConfig(url, config, executionContext);

  const playwright = await loadPlaywright<PlaywrightModule>();
  const headless = asBoolean(args.headless, true);
  const timeout = clampInt(args.timeoutMs, 20000, 2000, 120000);
  const waitUntil = parseWaitUntil(args.waitUntil);
  const stateMode = options?.stateMode ?? "stateless";
  const browserSessionId = stateMode === "session" ? resolveBrowserSessionId(args, executionContext) : undefined;
  if (browserSessionId) {
    await assertBrowserSessionScope(browserSessionId, "browser.interact", executionContext, args);
  }
  const previousSessionState = browserSessionId
    ? cloneBrowserSessionState(getBrowserSessionState(browserSessionId))
    : undefined;
  const browser = await launchPlaywrightChromium(playwright, headless);
  let egressProxy: BrowserEgressProxy | undefined;
  const abortSignal = executionContext?.signal;
  const abortHandler = abortSignal
    ? () => {
        void browser.close().catch(() => undefined);
        void egressProxy?.close().catch(() => undefined);
      }
    : undefined;

  try {
    if (abortSignal && abortHandler) {
      abortSignal.addEventListener("abort", abortHandler, { once: true });
      throwIfBrowserExecutionAborted(abortSignal);
    }
    const grantAllowlist = getGrantHostAllowlist(executionContext);
    egressProxy = await startBrowserEgressProxy({
      allowlist: resolveNetworkAllowlist(config, executionContext),
      additionalAllowlists: grantAllowlist.length > 0 ? [grantAllowlist] : undefined,
      signal: abortSignal,
      connectTimeoutMs: timeout,
    });
    const context = await browser.newContext(
      buildPlaywrightContextOptions(args, previousSessionState, egressProxy.serverUrl),
    );
    if (previousSessionState?.geolocation) {
      await context.grantPermissions?.(["geolocation"], { origin: new URL(url).origin });
    }
    if (previousSessionState && Object.keys(previousSessionState.sessionStorage).length > 0) {
      await context.addInitScript?.((sessionStorageByOrigin: BrowserStorageBucket) => {
        const entries = sessionStorageByOrigin[window.location.origin];
        if (!entries) {
          return;
        }
        window.sessionStorage.clear();
        for (const [key, value] of Object.entries(entries)) {
          window.sessionStorage.setItem(key, value);
        }
      }, previousSessionState.sessionStorage);
    }
    const guards = await installBrowserRequestGuards(context, [
      resolveNetworkAllowlist(config, executionContext),
      ...(grantAllowlist.length > 0 ? [grantAllowlist] : []),
    ]);
    const page = await context.newPage();
    if (!guards.contextRouted && page.route) {
      await page.route("**/*", guards.guardRequest);
    }
    const response = await page
      .goto(url, {
        timeout,
        waitUntil,
      })
      .catch((error: unknown) => {
        const guardError = guards.getError();
        if (guardError) {
          throw guardError;
        }
        throw error;
      });
    const navigationGuardError = guards.getError();
    if (navigationGuardError) {
      throw navigationGuardError;
    }

    const initialFinalUrl = page.url();
    assertAllowedHttpUrl(initialFinalUrl);
    assertHostAllowedForConfig(initialFinalUrl, config, executionContext);

    const result = await run(page, response?.status(), initialFinalUrl);
    const laterGuardError = guards.getError();
    if (laterGuardError) {
      throw laterGuardError;
    }
    const settledFinalUrl = page.url();
    assertAllowedHttpUrl(settledFinalUrl);
    assertHostAllowedForConfig(settledFinalUrl, config, executionContext);
    if (browserSessionId) {
      const storageState = await context.storageState?.();
      const nextState: BrowserSessionState = {
        cookies: (storageState?.cookies ?? previousSessionState?.cookies ?? []).map((cookie) => ({ ...cookie })),
        localStorage: storageState
          ? Object.fromEntries(
              storageState.origins.map((originRecord) => [
                originRecord.origin,
                Object.fromEntries(originRecord.localStorage.map((entry) => [entry.name, entry.value])),
              ]),
            )
          : cloneBrowserStorageBucket(previousSessionState?.localStorage ?? {}),
        sessionStorage: await snapshotBrowserSessionStorage(page, settledFinalUrl, previousSessionState),
        locale: previousSessionState?.locale,
        timezoneId: previousSessionState?.timezoneId,
        geolocation: previousSessionState?.geolocation ? { ...previousSessionState.geolocation } : undefined,
        extraHTTPHeaders: previousSessionState?.extraHTTPHeaders
          ? { ...previousSessionState.extraHTTPHeaders }
          : undefined,
        httpCredentials: previousSessionState?.httpCredentials
          ? { ...previousSessionState.httpCredentials }
          : undefined,
        updatedAt: Date.now(),
      };
      // A terminal child can clear its volatile state while an awaited snapshot
      // finishes. Never resurrect that state after execution cancellation.
      throwIfBrowserExecutionAborted(abortSignal);
      storeBrowserSessionState(browserSessionId, nextState);
    }
    return {
      url,
      ...result,
      finalUrl: settledFinalUrl,
      browserSessionId,
    };
  } finally {
    if (abortSignal && abortHandler) {
      abortSignal.removeEventListener("abort", abortHandler);
    }
    await browser.close().catch(() => undefined);
    await egressProxy?.close().catch(() => undefined);
  }
}

function throwIfBrowserExecutionAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    throw error;
  }
}

async function extractText(page: PlaywrightPage, selector: string, maxChars: number): Promise<string> {
  return (await extractSelectorText(page, selector, maxChars)).text;
}

/** Falls back to the whole page when the selector can't be read, and says so. */
async function extractSelectorText(
  page: PlaywrightPage,
  selector: string,
  maxChars: number,
): Promise<{ text: string; missed?: { wholePageText: true; selectorNote: string } }> {
  await page.waitForTimeout(750);
  try {
    const text = await page.locator(selector).first().innerText({
      timeout: 5000,
    });
    return { text: text.replace(/\s+/g, " ").trim().slice(0, maxChars) };
  } catch {
    const text = await page.locator("body").first().innerText({ timeout: 5000 });
    return {
      text: text.replace(/\s+/g, " ").trim().slice(0, maxChars),
      ...(selector === "body"
        ? {}
        : {
            missed: {
              wholePageText: true,
              selectorNote: "Nothing could be read with this selector, so the text is from the whole page.",
            },
          }),
    };
  }
}

interface WeatherSnapshot {
  summary: string;
  location?: string;
  condition?: string;
  temperature?: string;
}

const PAGE_SETTLE_MAX_MS = 3000;

/** Lets a page built by scripts load its content. A page that never goes quiet is read after the limit. */
async function waitForPageToSettle(page: PlaywrightPage): Promise<void> {
  await Promise.race([
    page.waitForLoadState("networkidle").catch(() => undefined),
    page.waitForTimeout(PAGE_SETTLE_MAX_MS),
  ]);
}

const WEATHER_PAGE_PATTERN =
  /weather(?![a-z])|weather(?:map|api|channel|underground)|\b(?:hourly|daily|local|\d{1,2}[- ]day)[- ]forecast\b|\bcurrent conditions\b/i;

/** Weather words also appear on ordinary pages, so only a page that says it is about weather gets a snapshot. */
function looksLikeWeatherPage(url: string, title: string): boolean {
  return (
    namesWeather(url, title) ||
    /^\s*forecast(?:\s+for\b|\s*(?:$|[|–—-]))/i.test(title) ||
    /\/forecast(?:\/|$)/i.test(readUrlParts(url).pathname)
  );
}

function namesWeather(url: string, title: string): boolean {
  const { hostname, pathname } = readUrlParts(url);
  return WEATHER_PAGE_PATTERN.test(title) || WEATHER_PAGE_PATTERN.test(`${hostname}${pathname}`);
}

function readUrlParts(url: string): { hostname: string; pathname: string } {
  try {
    return new URL(url);
  } catch {
    return { hostname: "", pathname: "" };
  }
}

/** A page that only says "forecast" may be about sales, where "clear" is no weather. A temperature settles it. */
function showsWeather(page: PlaywrightPage, title: string, temperature?: string, condition?: string): boolean {
  return Boolean(temperature || (condition && namesWeather(page.url(), title)));
}

async function extractWeatherSnapshot(page: PlaywrightPage, title: string): Promise<WeatherSnapshot | undefined> {
  if (
    !namesWeather(page.url(), title) &&
    !normalizeTemperature(title) &&
    !normalizeTemperature(await extractText(page, "body", Number.POSITIVE_INFINITY))
  ) {
    // A forecast of something else: its weather widgets would only be waited for.
    return undefined;
  }
  await page.waitForTimeout(900);
  const [rawTemperature, rawCondition, rawLocation] = await Promise.all([
    readFirstLocatorText(page, [
      "[data-testid='TemperatureValue']",
      "[data-testid='TemperatureValue'] span",
      "[class*='CurrentConditions--tempValue']",
      "[class*='CurrentConditions--tempValue'] span",
      "[class*='CurrentConditions--primary-temp']",
      "span[data-testid*='Temperature']",
    ]),
    readFirstLocatorText(page, [
      "[data-testid='wxPhrase']",
      "[data-testid='wxPhrase'] span",
      "[class*='CurrentConditions--phraseValue']",
      "[class*='CurrentConditions--phraseValue'] span",
      "[class*='CurrentConditions--condition']",
    ]),
    readFirstLocatorText(page, [
      "[data-testid='PresentationName']",
      "[data-testid='LocationPageTitle']",
      "[class*='CurrentConditions--location']",
      "h1[data-testid*='LocationPageTitle']",
      "h1",
    ]),
  ]);
  const body = await extractText(page, "body", 3500);

  const temperature = normalizeTemperature(rawTemperature) ?? normalizeTemperature(title) ?? normalizeTemperature(body);
  const condition = normalizeCondition(rawCondition) ?? normalizeCondition(title) ?? normalizeCondition(body);
  const location = normalizeLocation(rawLocation) ?? extractLocationFromTitle(title) ?? normalizeLocation(title);

  if (!showsWeather(page, title, temperature, condition)) {
    return undefined;
  }

  const parts = [location, temperature, condition].filter(Boolean).join(" | ");
  return {
    summary: `Current weather snapshot: ${parts}.`,
    location: location ?? undefined,
    condition: condition ?? undefined,
    temperature: temperature ?? undefined,
  };
}

async function extractWeatherSnapshotFromVisualTree(
  page: PlaywrightPage,
  title: string,
  maxChars: number,
): Promise<{ weather: WeatherSnapshot; visualTextSnippet: string } | undefined> {
  const visualText = await extractVisualTextFromAccessibilityTree(page, Math.max(800, maxChars));
  if (!visualText) {
    return undefined;
  }

  const temperature = normalizeTemperature(visualText) ?? normalizeTemperature(title);
  const condition = normalizeCondition(visualText) ?? normalizeCondition(title);
  const location = extractLocationFromTitle(title) ?? normalizeLocation(visualText) ?? normalizeLocation(title);

  if (!showsWeather(page, title, temperature, condition)) {
    return undefined;
  }

  const parts = [location, temperature, condition].filter(Boolean).join(" | ");
  return {
    weather: {
      summary: `Visual weather snapshot: ${parts}.`,
      location: location ?? undefined,
      condition: condition ?? undefined,
      temperature: temperature ?? undefined,
    },
    visualTextSnippet: visualText.slice(0, 900),
  };
}

async function extractVisualTextFromAccessibilityTree(
  page: PlaywrightPage,
  maxChars: number,
): Promise<string | undefined> {
  if (!page.accessibility?.snapshot) {
    return undefined;
  }

  try {
    const root = await page.accessibility.snapshot({ interestingOnly: false });
    if (!root) {
      return undefined;
    }
    const chunks: string[] = [];
    collectAccessibilityText(root, chunks);
    const merged = chunks.join(" ").replace(/\s+/g, " ").trim();
    return merged ? merged.slice(0, maxChars) : undefined;
  } catch {
    return undefined;
  }
}

function collectAccessibilityText(node: AccessibilitySnapshotNode, output: string[]): void {
  if (typeof node.name === "string" && node.name.trim()) {
    output.push(node.name.trim());
  }
  if (typeof node.value === "string" && node.value.trim()) {
    output.push(node.value.trim());
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectAccessibilityText(child, output);
    }
  }
}

/** The first selector in the list with text wins. A missing one waits out its timeout, so all are asked at once. */
async function readFirstLocatorText(page: PlaywrightPage, selectors: string[]): Promise<string | undefined> {
  const texts = await Promise.all(
    selectors.map(async (selector) => {
      try {
        const value = await page.locator(selector).first().innerText({ timeout: 1200 });
        return value.replace(/\s+/g, " ").trim();
      } catch {
        // This selector is not on the page; another one may be.
        return "";
      }
    }),
  );
  return texts.find(Boolean);
}

function normalizeTemperature(input: string | undefined): string | undefined {
  const value = (input ?? "").replace(/\s+/g, " ").trim();
  if (!value) {
    return undefined;
  }

  const direct = value.match(/(-?\d{1,3})\s*°\s*([FC])?/i);
  if (direct) {
    const unit = direct[2] ? direct[2].toUpperCase() : "";
    return `${direct[1]}°${unit}`;
  }

  const fahrenheitWord = value.match(/(-?\d{1,3})\s*(degrees?|deg)\s*fahrenheit/i);
  if (fahrenheitWord) {
    return `${fahrenheitWord[1]}°F`;
  }
  const celsiusWord = value.match(/(-?\d{1,3})\s*(degrees?|deg)\s*celsius/i);
  if (celsiusWord) {
    return `${celsiusWord[1]}°C`;
  }

  const jsonLike = value.match(/(?:temp(?:erature)?|currentTemp|feelsLike)[^0-9-]{0,12}(-?\d{1,3})/i);
  if (jsonLike) {
    return `${jsonLike[1]}°`;
  }

  return undefined;
}

function normalizeCondition(input: string | undefined): string | undefined {
  const value = (input ?? "").replace(/\s+/g, " ").trim();
  if (!value) {
    return undefined;
  }

  const phrase = value.match(
    /\b(sunny|mostly sunny|partly cloudy|cloudy|overcast|rain|rainy|showers|snow|snowy|fog|mist|haze|clear|windy|thunderstorms?)\b/i,
  );
  if (!phrase) {
    return undefined;
  }
  return phrase[0]
    .split(" ")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function normalizeLocation(input: string | undefined): string | undefined {
  const value = (input ?? "").replace(/\s+/g, " ").trim();
  if (!value) {
    return undefined;
  }

  const cleaned = value
    .replace(/\b(weather|forecast|today|hourly|current conditions)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 3) {
    return undefined;
  }
  if (/^-?\d{1,3}\s*°[FC]?$/i.test(cleaned) || cleaned.includes("°")) {
    return undefined;
  }
  if (/^\d+$/.test(cleaned)) {
    return undefined;
  }
  return cleaned.slice(0, 80);
}

function extractLocationFromTitle(title: string): string | undefined {
  const value = title.replace(/\s+/g, " ").trim();
  if (!value) {
    return undefined;
  }

  const weatherFor = value.match(/\bfor\s+(.+?)\s*(?:\||$)/i);
  if (weatherFor?.[1]) {
    return normalizeLocation(weatherFor[1]);
  }

  const dashSplit = value.split("|")[0]?.trim();
  return normalizeLocation(dashSplit);
}

function parseStep(value: unknown): BrowserStepInput {
  if (!value || typeof value !== "object") {
    throw new Error("browser.interact step must be an object");
  }
  const step = value as Record<string, unknown>;
  const action = asString(step.action) as BrowserStepInput["action"] | undefined;
  if (!action || !["click", "type", "press", "wait_for_selector", "wait"].includes(action)) {
    throw new Error(
      `Unsupported browser.interact step action: ${String(step.action ?? "")}. Supported actions: click, type, press, wait_for_selector, wait. Use browser.extract or browser.navigate for read-only page text.`,
    );
  }
  return {
    action,
    selector: asString(step.selector),
    text: asString(step.text),
    key: asString(step.key),
    timeoutMs: typeof step.timeoutMs === "number" ? step.timeoutMs : undefined,
  };
}

function buildSearchUrl(engine: string, query: string): string {
  const encoded = encodeURIComponent(query);
  if (engine === "google") {
    return `https://www.google.com/search?q=${encoded}`;
  }
  if (engine === "bing") {
    return `https://www.bing.com/search?q=${encoded}`;
  }
  return `https://lite.duckduckgo.com/lite/?q=${encoded}`;
}

function normalizeSearchEngine(engine: string | undefined): "auto" | "duckduckgo" | "bing" | "google" | undefined {
  if (!engine) {
    return undefined;
  }
  if (engine === "auto" || engine === "duckduckgo" || engine === "bing" || engine === "google") {
    return engine;
  }
  return undefined;
}

function normalizeSearchBackend(
  backend: string | undefined,
): "native" | "firecrawl" | "ollama" | "official" | undefined {
  if (!backend) {
    return undefined;
  }
  const normalized = backend.toLowerCase();
  if (normalized === "native" || normalized === "firecrawl" || normalized === "ollama" || normalized === "official") {
    return normalized;
  }
  return undefined;
}

function assertOfficialSearchProviderHostsAllowed(
  providers: Array<"brave" | "parallel">,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): void {
  const targets = {
    brave: "https://api.search.brave.com/res/v1/web/search",
    parallel: "https://api.parallel.ai/v1/search",
  } as const;
  for (const provider of providers) {
    const target = targets[provider];
    assertHostAllowedForConfig(target, config, executionContext);
    if (executionContext?.matchedGrantAllowedHosts !== undefined) {
      assertHostAllowed(target, getGrantHostAllowlist(executionContext));
    }
  }
}

function normalizeResearchFreshness(value: unknown): "any" | "day" | "week" | "month" | undefined {
  return value === "any" || value === "day" || value === "week" || value === "month" ? value : undefined;
}

function normalizeBrowserReadBackend(backend: string | undefined): "native" | "firecrawl" {
  return backend?.toLowerCase() === "firecrawl" ? "firecrawl" : "native";
}

function parseWaitUntil(input: unknown): "load" | "domcontentloaded" | "networkidle" {
  const value = asString(input)?.toLowerCase();
  if (value === "load" || value === "networkidle" || value === "domcontentloaded") {
    return value;
  }
  return "domcontentloaded";
}

function ensureSelector(value: string | undefined, action: string): string {
  if (!value || !value.trim()) {
    throw new Error(`browser.interact ${action} step requires selector`);
  }
  return value;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown, field: string): string {
  const parsed = asString(value);
  if (!parsed) {
    throw new Error(`${field} is required`);
  }
  return parsed;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") {
      return true;
    }
    if (value.toLowerCase() === "false") {
      return false;
    }
  }
  return fallback;
}

function assertAllowedHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol for browser tool: ${parsed.protocol}`);
  }
}

function assertAllowedWebSocketUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid WebSocket URL: ${url}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket URL protocol for browser tool: ${parsed.protocol}`);
  }
}

async function executeBrowserSearchFallback(
  query: string,
  limit: number,
  config: ToolPolicyConfig,
  engine: string,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<{
  finalUrl: string;
  results: Array<{ title: string; url: string; snippet: string }>;
}> {
  const url = buildSearchUrl(engine, query);
  const page = await fetchTextAllowlisted(url, config, executionContext, signal);
  return {
    finalUrl: page.finalUrl,
    results: filterBrowserSearchResultsForPolicy(
      parseSearchResults(page.html, Math.max(limit * 20, 80), page.finalUrl),
      config,
      executionContext,
      limit,
    ),
  };
}

async function applySearchBackend(
  base: {
    requestedEngine?: string;
    engine: string;
    query: string;
    finalUrl: string;
    results: Array<{ title: string; url: string; snippet: string }>;
  },
  input: {
    args: Record<string, unknown>;
    config: ToolPolicyConfig;
    requestedBackend?: "ollama";
    signal?: AbortSignal;
  },
): Promise<
  typeof base & {
    summaryBackend?: "ollama";
    summaryBackendUsed?: boolean;
    backendWarning?: string;
    summary?: string;
  }
> {
  if (!input.requestedBackend || base.results.length === 0) {
    return base;
  }

  try {
    const summary = await summarizeSearchResultsWithOllama(base.query, base.results, input);
    return {
      ...base,
      summaryBackend: "ollama",
      summaryBackendUsed: true,
      summary,
    };
  } catch (error) {
    return {
      ...base,
      summaryBackend: "ollama",
      summaryBackendUsed: false,
      backendWarning: (error as Error).message,
    };
  }
}

async function summarizeSearchResultsWithOllama(
  query: string,
  results: Array<{ title: string; url: string; snippet: string }>,
  input: {
    args: Record<string, unknown>;
    config: ToolPolicyConfig;
    signal?: AbortSignal;
  },
): Promise<string> {
  const endpoint = resolveOllamaSearchEndpoint(input.args);
  assertAllowedHttpUrl(endpoint);
  assertHostAllowedForConfig(endpoint, input.config);

  const model = asString(input.args.ollamaModel) ?? process.env.GOATCITADEL_OLLAMA_SEARCH_MODEL?.trim() ?? "llama3.2";
  const renderedResults = results
    .slice(0, 8)
    .map((result, index) => `${index + 1}. ${result.title}\nURL: ${result.url}\nSnippet: ${result.snippet}`)
    .join("\n\n");
  const prompt = [
    "Summarize the most relevant web results for the query below.",
    "Use only the provided results.",
    "Keep the answer concise and high-signal.",
    "",
    `Query: ${query}`,
    "",
    renderedResults,
  ].join("\n");

  const response = await fetchAllowlisted(endpoint, {
    allowlist: input.config.sandbox.networkAllowlist,
    timeoutMs: 15_000,
    init: {
      method: "POST",
      signal: input.signal,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: {
          temperature: 0.2,
        },
      }),
    },
  });
  if (!response.ok) {
    throw new Error(`Ollama search backend failed (${response.status} ${response.statusText}).`);
  }
  const payload = (await response.json()) as Record<string, unknown>;
  const summary = typeof payload.response === "string" ? payload.response.trim() : "";
  if (!summary) {
    throw new Error("Ollama search backend returned no summary.");
  }
  return summary;
}

function resolveOllamaSearchEndpoint(args: Record<string, unknown>): string {
  const explicit = asString(args.ollamaUrl);
  if (explicit) {
    return explicit;
  }
  const envHost = process.env.OLLAMA_HOST?.trim() || process.env.GOATCITADEL_OLLAMA_SEARCH_URL?.trim();
  const base = envHost && envHost.length > 0 ? trimTrailingSlashes(envHost) : "http://127.0.0.1:11434";
  return base.endsWith("/api/generate") ? base : `${base}/api/generate`;
}

function resolveFirecrawlRuntimeConfig(
  args: Record<string, unknown>,
  executionContext?: BrowserExecutionContext,
): {
  baseUrl: string;
  timeoutMs: number;
  apiKey?: string;
} {
  const pinned = pinFirecrawlEndpoint(args, executionContext?.resolveFirecrawlEndpoint?.());
  const baseUrl =
    pinned?.baseUrl ??
    asString(args.firecrawlBaseUrl) ??
    process.env.FIRECRAWL_BASE_URL?.trim() ??
    "http://127.0.0.1:3002";
  const timeoutMs = clampInt(args.firecrawlTimeoutMs, 20_000, 1_000, 120_000);
  const apiKeyEnv =
    pinned?.apiKeyEnv ??
    normalizeFirecrawlApiKeyEnvName(asString(args.firecrawlApiKeyEnv)) ??
    normalizeFirecrawlApiKeyEnvName(process.env.GOATCITADEL_FIRECRAWL_API_KEY_ENV) ??
    "FIRECRAWL_API_KEY";
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
  return {
    baseUrl: trimTrailingSlashes(baseUrl),
    timeoutMs,
    apiKey: apiKey || undefined,
  };
}

/** The keychain key wins; the environment variable named by `firecrawlApiKeyEnv` is the fallback. */
async function withFirecrawlKeychainCredential<T extends { apiKey?: string; baseUrl: string }>(
  firecrawl: T,
  executionContext?: BrowserExecutionContext,
): Promise<T> {
  let keychainKey: string | undefined;
  try {
    keychainKey = (await executionContext?.resolveFirecrawlCredential?.(firecrawl.baseUrl))?.trim();
  } catch {
    // A keychain outage keeps the environment fallback and never surfaces a credential value.
  }
  return keychainKey ? { ...firecrawl, apiKey: keychainKey } : firecrawl;
}

function isCanonicalLocalFirecrawlBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.port === "3002";
  } catch {
    return false;
  }
}

function assertFirecrawlBaseUrlAllowed(baseUrl: string, config: ToolPolicyConfig): void {
  assertAllowedHttpUrl(baseUrl);
  if (isCanonicalLocalFirecrawlBaseUrl(baseUrl)) {
    return;
  }
  assertHostAllowedForConfig(baseUrl, config);
  assertNotPrivateOrReservedHost(baseUrl, config.sandbox.networkAllowlist);
}

const FIRECRAWL_SEARCH_PATH = "/v2/search";

async function fetchFirecrawlEndpoint(
  firecrawl: { baseUrl: string; timeoutMs: number },
  path: string,
  config: ToolPolicyConfig,
  init: RequestInit,
  callerSignal?: AbortSignal,
): Promise<Response> {
  if (isFirecrawlCoolingDown(firecrawl.baseUrl)) {
    throw new FirecrawlUnavailableError(firecrawl.baseUrl);
  }
  const targetUrl = `${firecrawl.baseUrl}${path}`;
  const options = isCanonicalLocalFirecrawlBaseUrl(firecrawl.baseUrl)
    ? { allowlist: ["127.0.0.1:3002", "localhost:3002"], timeoutMs: firecrawl.timeoutMs, init }
    : { allowlist: config.sandbox.networkAllowlist, timeoutMs: firecrawl.timeoutMs, init };
  let response: Response;
  try {
    response = await fetchAllowlisted(targetUrl, options);
  } catch (error) {
    if (isFirecrawlConnectFailure(error, callerSignal, { countTimeouts: path === FIRECRAWL_SEARCH_PATH })) {
      recordFirecrawlConnectFailure(firecrawl.baseUrl);
    }
    throw error;
  }
  recordFirecrawlSuccess(firecrawl.baseUrl);
  return response;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

async function executeBrowserSearchViaFirecrawl(
  query: string,
  limit: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): Promise<Record<string, unknown> & { found: boolean }> {
  const firecrawl = await withFirecrawlKeychainCredential(
    resolveFirecrawlRuntimeConfig(args, executionContext),
    executionContext,
  );
  assertFirecrawlBaseUrlAllowed(firecrawl.baseUrl, config);
  const response = await fetchFirecrawlEndpoint(
    firecrawl,
    FIRECRAWL_SEARCH_PATH,
    config,
    {
      method: "POST",
      signal: executionContext?.signal ?? AbortSignal.timeout(firecrawl.timeoutMs),
      headers: {
        "Content-Type": "application/json",
        ...(firecrawl.apiKey ? { Authorization: `Bearer ${firecrawl.apiKey}` } : {}),
      },
      body: JSON.stringify({
        query,
        limit,
      }),
    },
    executionContext?.signal,
  );
  if (!response.ok) {
    throw new Error(`Firecrawl search failed (${response.status} ${response.statusText}).`);
  }
  const payload = (await response.json()) as Record<string, unknown>;
  const payloadData = asRecord(payload.data);
  const items = readFirecrawlSearchItems(payload);
  const allowed = items
    .map((item) => normalizeFirecrawlSearchResult(item))
    .filter((item): item is BrowserSearchHit => Boolean(item))
    .filter((item) => isBrowserSearchResultAllowed(item.url, config, executionContext));
  const ranked = rankBrowserSearchHits(query, allowed);
  return {
    found: items.length > 0,
    query,
    engine: "firecrawl",
    finalUrl: `${firecrawl.baseUrl}/v2/search`,
    results: ranked.results.slice(0, limit),
    summary: asString(payloadData.summary) ?? asString(payload.summary),
    ...(ranked.note ? { message: ranked.note } : {}),
  };
}

/** `/v2/search` groups results by source (`web` is the default); older replies list them in `data` or `data.results`. */
function readFirecrawlSearchItems(payload: Record<string, unknown>): unknown[] {
  if (Array.isArray(payload.data)) {
    return payload.data;
  }
  const payloadData = asRecord(payload.data);
  if (Array.isArray(payloadData.web)) {
    return payloadData.web;
  }
  return Array.isArray(payloadData.results) ? payloadData.results : [];
}

function normalizeFirecrawlSearchResult(value: unknown): { title: string; url: string; snippet: string } | undefined {
  const item = asRecord(value);
  const url = asString(item.url) ?? asString(item.sourceURL) ?? asString(item.sourceUrl);
  if (!url) {
    return undefined;
  }
  return {
    title: asString(item.title) ?? url,
    url,
    snippet: asString(item.description) ?? asString(item.snippet) ?? asString(item.markdown) ?? "",
  };
}

function isBrowserSearchResultAllowed(
  url: string,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
): boolean {
  try {
    void config;
    assertAllowedHttpUrl(url);
    assertHostAllowedForGrant(url, executionContext);
    assertNotPrivateOrReservedHost(url);
    return true;
  } catch {
    return false;
  }
}

function filterBrowserSearchResultsForPolicy(
  results: Array<{ title: string; url: string; snippet: string }>,
  config: ToolPolicyConfig,
  executionContext: BrowserExecutionContext | undefined,
  limit: number,
): Array<{ title: string; url: string; snippet: string }> {
  const filtered: Array<{ title: string; url: string; snippet: string }> = [];
  for (const result of results) {
    if (!isBrowserSearchResultAllowed(result.url, config, executionContext)) {
      continue;
    }
    filtered.push(result);
    if (filtered.length >= limit) {
      break;
    }
  }
  return filtered;
}

async function executeBrowserNavigateViaFirecrawl(
  url: string,
  maxChars: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const scrape = await executeFirecrawlScrape(url, ["markdown", "html"], args, config, executionContext, signal);
  return {
    url,
    finalUrl: scrape.finalUrl,
    title: scrape.title,
    status: scrape.status,
    textSnippet: (scrape.markdown || extractHtmlText(scrape.html, maxChars)).slice(0, maxChars),
    extractionMode: scrape.markdown ? "firecrawl-markdown" : "firecrawl-html",
  };
}

async function executeBrowserExtractViaFirecrawl(
  url: string,
  selector: string,
  maxChars: number,
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const scrape = await executeFirecrawlScrape(url, ["html", "markdown"], args, config, executionContext, signal);
  const extracted = await extractHtmlSelectorText(scrape.html, selector, maxChars, signal);
  return {
    url,
    finalUrl: scrape.finalUrl,
    title: scrape.title,
    selector,
    status: scrape.status,
    text: extracted.text,
    extractionMode: extracted.extractionMode,
  };
}

async function executeFirecrawlScrape(
  url: string,
  formats: string[],
  args: Record<string, unknown>,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<{
  finalUrl: string;
  title: string;
  status: number;
  markdown: string;
  html: string;
}> {
  const firecrawl = await withFirecrawlKeychainCredential(
    resolveFirecrawlRuntimeConfig(args, executionContext),
    executionContext,
  );
  assertFirecrawlBaseUrlAllowed(firecrawl.baseUrl, config);
  assertAllowedHttpUrl(url);
  assertHostAllowedForConfig(url, config, executionContext);
  assertNotPrivateOrReservedHost(url);
  const response = await fetchFirecrawlEndpoint(
    firecrawl,
    "/v2/scrape",
    config,
    {
      method: "POST",
      signal: signal ?? AbortSignal.timeout(firecrawl.timeoutMs),
      headers: {
        "Content-Type": "application/json",
        ...(firecrawl.apiKey ? { Authorization: `Bearer ${firecrawl.apiKey}` } : {}),
      },
      body: JSON.stringify({
        url,
        formats,
      }),
    },
    signal,
  );
  if (!response.ok) {
    throw new Error(`Firecrawl scrape failed (${response.status} ${response.statusText}).`);
  }
  const payload = (await response.json()) as Record<string, unknown>;
  const data = asRecord(payload.data);
  const metadata = asRecord(data.metadata);
  const html = asString(data.html) ?? "";
  const markdown = asString(data.markdown) ?? asString(data.content) ?? "";
  const reportedFinalUrl = asString(metadata.sourceURL) ?? asString(metadata.sourceUrl) ?? asString(data.url);
  const grantAllowlist = getGrantHostAllowlist(executionContext);
  if (!reportedFinalUrl && (config.sandbox.networkAllowlist.length > 0 || grantAllowlist.length > 0)) {
    throw new Error("Firecrawl did not report a final source URL; refusing to return allowlist-constrained content.");
  }
  const finalUrl = reportedFinalUrl ?? url;
  assertAllowedHttpUrl(finalUrl);
  assertHostAllowedForConfig(finalUrl, config, executionContext);
  assertNotPrivateOrReservedHost(finalUrl);
  return {
    finalUrl,
    title: asString(metadata.title) ?? asString(data.title) ?? extractHtmlTitle(html) ?? finalUrl,
    status: typeof metadata.statusCode === "number" ? metadata.statusCode : response.status,
    markdown,
    html,
  };
}

async function extractHtmlSelectorText(
  html: string,
  selector: string,
  maxChars: number,
  signal?: AbortSignal,
): Promise<{ text: string; extractionMode: string }> {
  if (!html) {
    return {
      text: "",
      extractionMode: selector === "body" ? "firecrawl-html" : "firecrawl-html-body-fallback",
    };
  }

  try {
    const playwright = await loadPlaywright<PlaywrightModule>();
    const browser = await launchPlaywrightChromium(playwright, true);
    try {
      // This is the site's own HTML, so nothing in it may run or call out. Offline alone still lets a frame through.
      const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: "block" });
      const page = await context.newPage();
      if (!context.route || !page.setContent) {
        throw new Error("Playwright route or page.setContent is unavailable.");
      }
      await context.route("**/*", (route) => route.abort("aborted"));
      throwIfBrowserExecutionAborted(signal);
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const text = await page.locator(selector).first().innerText({ timeout: 5_000 });
      return {
        text: text.replace(/\s+/g, " ").trim().slice(0, maxChars),
        extractionMode: "firecrawl-html-selector",
      };
    } finally {
      await browser.close().catch(() => undefined);
    }
  } catch {
    return {
      text: extractHtmlText(html, maxChars),
      extractionMode: selector === "body" ? "firecrawl-html" : "firecrawl-html-body-fallback",
    };
  }
}

async function executeBrowserNavigateFallback(
  url: string,
  maxChars: number,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const page = await fetchTextAllowlisted(url, config, executionContext, signal);
  const title = extractHtmlTitle(page.html) ?? page.finalUrl;
  const textSnippet = extractHtmlText(page.html, maxChars);
  return {
    url,
    finalUrl: page.finalUrl,
    title,
    status: 200,
    textSnippet,
    extractionMode: "html-fetch",
  };
}

async function executeBrowserExtractFallback(
  url: string,
  selector: string,
  maxChars: number,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const page = await fetchTextAllowlisted(url, config, executionContext, signal);
  const title = extractHtmlTitle(page.html) ?? page.finalUrl;
  const text = extractHtmlText(page.html, maxChars);
  return {
    url,
    finalUrl: page.finalUrl,
    title,
    selector,
    status: 200,
    text,
    extractionMode: selector === "body" ? "html-fetch" : "html-fetch-body-fallback",
  };
}

async function fetchTextAllowlisted(
  url: string,
  config: ToolPolicyConfig,
  executionContext?: BrowserExecutionContext,
  signal?: AbortSignal,
): Promise<{ html: string; finalUrl: string }> {
  assertAllowedHttpUrl(url);
  assertHostAllowedForConfig(url, config, executionContext);
  const grantAllowlist = getGrantHostAllowlist(executionContext);

  const response = await fetchAllowlisted(url, {
    allowlist: resolveNetworkAllowlist(config, executionContext),
    additionalAllowlists: grantAllowlist.length > 0 ? [grantAllowlist] : undefined,
    timeoutMs: 20_000,
    trustedCrossOriginHeaders: ["accept", "user-agent"],
    init: {
      method: "GET",
      signal,
      headers: {
        "User-Agent": "GoatCitadel/1.0.0 (+https://localhost)",
        Accept: "text/html,application/xhtml+xml",
      },
    },
  });

  const finalUrl = response.url || url;
  assertAllowedHttpUrl(finalUrl);
  assertHostAllowedForConfig(finalUrl, config, executionContext);

  if (!response.ok) {
    throw new Error(`Search fetch failed (${response.status})`);
  }

  return {
    html: await response.text(),
    finalUrl,
  };
}

/** Bing links "example.com https://example.com › page" to the same address as the headline that follows it. */
const SEARCH_BREADCRUMB_TITLE = /^[a-z0-9.-]+\.[a-z]{2,}\s*https?:\/\//i;

function parseSearchResults(
  html: string,
  limit: number,
  baseUrl: string,
): Array<{ title: string; url: string; snippet: string }> {
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();
  const anchorPattern = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null && out.length < limit) {
    const rawHref = decodeHtmlEntities(match[1] ?? "").trim();
    const resolvedUrl = normalizeSearchResultUrl(rawHref, baseUrl);
    if (!resolvedUrl || seen.has(resolvedUrl)) {
      continue;
    }

    const title = stripHtml(decodeHtmlEntities(match[2] ?? ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!title || SEARCH_BREADCRUMB_TITLE.test(title)) {
      continue;
    }

    const snippet = extractSnippetNear(html, match.index, match[1]!, 420);
    out.push({
      title: title.slice(0, 240),
      url: resolvedUrl,
      snippet,
    });
    seen.add(resolvedUrl);
  }

  return out;
}

function normalizeBrowserSearchResults(
  rawResults: Array<{ href: string; title: string; snippet: string }>,
  baseUrl: string,
  limit: number,
): Array<{ title: string; url: string; snippet: string }> {
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();
  for (const raw of rawResults) {
    const resolvedUrl = normalizeSearchResultUrl(raw.href, baseUrl);
    if (!resolvedUrl || seen.has(resolvedUrl)) {
      continue;
    }
    const title = raw.title.replace(/\s+/g, " ").trim();
    out.push({
      title: title.slice(0, 240),
      url: resolvedUrl,
      snippet: raw.snippet.replace(/\s+/g, " ").trim().slice(0, 420),
    });
    seen.add(resolvedUrl);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

const SEARCH_PAGE_CHROME_TITLE_PATTERNS = [
  /^(sign in|log in|login)$/i,
  /^(privacy|privacy policy)$/i,
  /^(terms|terms of service|terms of use)$/i,
  /^(settings|preferences)$/i,
  /^(feedback|help|support)$/i,
  /^(advertising|about|all regions)$/i,
];

const SEARCH_PAGE_CHROME_HOST_PATTERNS = [
  /^accounts\.google\.com$/i,
  /^support\.google\.com$/i,
  /^policies\.google\.com$/i,
  /^duckduckgo\.com$/i,
  /^www\.duckduckgo\.com$/i,
  /^lite\.duckduckgo\.com$/i,
  /^bing\.com$/i,
  /^www\.bing\.com$/i,
  /^help\.bing\.com$/i,
  /^search\.yahoo\.com$/i,
  /^www\.search\.yahoo\.com$/i,
];

const SEARCH_RESULT_PORTAL_HOST_PATTERNS = [
  /^google\./i,
  /^www\.google\./i,
  /^bing\.com$/i,
  /^www\.bing\.com$/i,
  /^duckduckgo\.com$/i,
  /^www\.duckduckgo\.com$/i,
  /^lite\.duckduckgo\.com$/i,
  /^search\.yahoo\.com$/i,
  /^www\.search\.yahoo\.com$/i,
];

const SEARCH_PAGE_CHROME_PATH_PATTERNS = [
  /^\/(preferences|settings|account|accounts|privacy|terms|policies|support|help)(\/|$)/i,
  /^\/search(\/|$)/i,
];

function filterLikelySearchResultCandidates(
  rawResults: Array<{ href: string; title: string; snippet: string }>,
  baseUrl: string,
): Array<{ href: string; title: string; snippet: string }> {
  return rawResults.filter((raw) => {
    const title = raw.title.replace(/\s+/g, " ").trim();
    if (
      !title ||
      SEARCH_BREADCRUMB_TITLE.test(title) ||
      SEARCH_PAGE_CHROME_TITLE_PATTERNS.some((pattern) => pattern.test(title))
    ) {
      return false;
    }
    const resolvedUrl = normalizeSearchResultUrl(raw.href, baseUrl);
    if (!resolvedUrl) {
      return false;
    }
    try {
      const parsed = new URL(resolvedUrl);
      const hostname = parsed.hostname.toLowerCase();
      const pathname = parsed.pathname.toLowerCase();
      if (SEARCH_PAGE_CHROME_HOST_PATTERNS.some((pattern) => pattern.test(hostname))) {
        return false;
      }
      if (SEARCH_PAGE_CHROME_PATH_PATTERNS.some((pattern) => pattern.test(pathname))) {
        return false;
      }
      const snippet = raw.snippet.replace(/\s+/g, " ").trim();
      if (
        !snippet &&
        title.split(/\s+/).length <= 2 &&
        SEARCH_RESULT_PORTAL_HOST_PATTERNS.some((pattern) => pattern.test(hostname))
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });
}

function normalizeSearchResultUrl(href: string, baseUrl: string): string | undefined {
  if (!href) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(href, baseUrl);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();

  if (host === "duckduckgo.com" || host === "www.duckduckgo.com" || host === "lite.duckduckgo.com") {
    const target = parsed.searchParams.get("uddg");
    return normalizeExternalResultTarget(target);
  }

  if (host === "www.google.com" || host === "google.com") {
    if (parsed.pathname === "/url") {
      return normalizeExternalResultTarget(parsed.searchParams.get("q") ?? parsed.searchParams.get("url"));
    }
    if (parsed.pathname.startsWith("/search") || parsed.pathname.startsWith("/httpservice/")) {
      return undefined;
    }
  }

  if (host === "www.bing.com" || host === "bing.com") {
    if (parsed.pathname.startsWith("/ck/")) {
      return normalizeExternalResultTarget(decodeBingRedirectUrl(parsed.searchParams.get("u")));
    }
    if (parsed.pathname === "/" || parsed.pathname.startsWith("/search")) {
      return undefined;
    }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  return parsed.toString();
}

function normalizeExternalResultTarget(target: string | null | undefined): string | undefined {
  if (!target) {
    return undefined;
  }
  try {
    const decoded = decodeURIComponent(target);
    if (!decoded.startsWith("http://") && !decoded.startsWith("https://")) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

function decodeBingRedirectUrl(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  const raw = value.startsWith("a1") ? value.slice(2) : value;
  const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
  if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
    return decoded;
  }
  return normalizeExternalResultTarget(value);
}

function extractSnippetNear(html: string, index: number, href: string, maxChars: number): string {
  const window = html.slice(Math.max(0, index), Math.min(html.length, index + 900));
  // Stop where the next result starts, or its name would be read as part of this one. Flat pages have no list items.
  let end = window.length;
  for (const tag of window.matchAll(/<\/(?:li|article)>|<a\b[^>]*?\bhref=["']([^"']+)["']/gi)) {
    if (tag[1] !== href) {
      end = tag.index;
      break;
    }
  }
  const stripped = stripHtml(decodeHtmlEntities(window.slice(0, end)))
    .replace(/\s+/g, " ")
    .trim();
  return stripped.slice(0, maxChars);
}

function extractHtmlTitle(html: string): string | undefined {
  const matched = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const raw = matched?.[1];
  if (!raw) {
    return undefined;
  }
  const title = stripHtml(decodeHtmlEntities(raw)).replace(/\s+/g, " ").trim();
  return title || undefined;
}

function extractHtmlText(html: string, maxChars: number): string {
  const withoutNoise = stripHtmlNoise(html);
  return stripHtml(decodeHtmlEntities(withoutNoise)).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function stripHtml(input: string): string {
  return stripHtmlTags(input);
}

function stripHtmlNoise(input: string): string {
  return stripHtmlNoiseTags(input, ["script", "style", "noscript"]);
}

function decodeHtmlEntities(input: string): string {
  const namedEntities: Record<string, string> = {
    amp: "&",
    quot: '"',
    lt: "<",
    gt: ">",
  };
  return input.replace(/&(?:amp|quot|#39|lt|gt|#x27|#x2F|#\d+);/gi, (entity) => {
    const normalized = entity.slice(1, -1).toLowerCase();
    if (normalized.startsWith("#")) {
      if (normalized === "#39" || normalized === "#x27") {
        return "'";
      }
      if (normalized === "#x2f") {
        return "/";
      }
      const numeric = Number(normalized.slice(1));
      // Use fromCodePoint (not fromCharCode, which truncates to 16 bits) so astral-plane
      // entities like &#128512; (😀) decode correctly. The range guard prevents fromCodePoint
      // from throwing RangeError on out-of-range values.
      return Number.isInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff ? String.fromCodePoint(numeric) : "";
    }
    return namedEntities[normalized] ?? "";
  });
}

type PlaywrightModule = {
  chromium: {
    launch: (options: { headless: boolean; args?: string[] }) => Promise<PlaywrightBrowser>;
  };
};

type PlaywrightContextOptions = {
  javaScriptEnabled?: boolean;
  offline?: boolean;
  serviceWorkers?: "block" | "allow";
  locale?: string;
  timezoneId?: string;
  geolocation?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  };
  extraHTTPHeaders?: Record<string, string>;
  httpCredentials?: {
    username: string;
    password: string;
  };
  storageState?: PlaywrightStorageState;
  proxy?: {
    server: string;
    bypass?: string;
  };
};

type PlaywrightStorageState = {
  cookies: BrowserCookieRecord[];
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
};

type PlaywrightBrowser = {
  newContext: (options?: PlaywrightContextOptions) => Promise<PlaywrightContext>;
  close: () => Promise<void>;
};

type PlaywrightContext = {
  route?: (url: string | RegExp, handler: (route: PlaywrightRoute) => Promise<void> | void) => Promise<void>;
  routeWebSocket?: (
    url: string | RegExp,
    handler: (route: PlaywrightWebSocketRoute) => Promise<void> | void,
  ) => Promise<void>;
  newPage: () => Promise<PlaywrightPage>;
  storageState?: () => Promise<PlaywrightStorageState>;
  addInitScript?: (
    fn: (sessionStorageByOrigin: BrowserStorageBucket) => void,
    arg: BrowserStorageBucket,
  ) => Promise<void>;
  grantPermissions?: (permissions: string[], options?: { origin?: string }) => Promise<void>;
};

type PlaywrightWebSocketRoute = {
  url: () => string;
  close: (options?: { code?: number; reason?: string }) => Promise<void>;
  connectToServer: () => PlaywrightWebSocketRoute;
};

type PlaywrightPage = {
  route?: (url: string | RegExp, handler: (route: PlaywrightRoute) => Promise<void> | void) => Promise<void>;
  goto: (
    url: string,
    options: { timeout: number; waitUntil: "load" | "domcontentloaded" | "networkidle" },
  ) => Promise<{ status: () => number } | null>;
  setContent?: (html: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" }) => Promise<void>;
  waitForLoadState: (state: "domcontentloaded" | "load" | "networkidle") => Promise<void>;
  waitForSelector: (selector: string, options: { timeout: number }) => Promise<void>;
  waitForTimeout: (timeoutMs: number) => Promise<void>;
  title: () => Promise<string>;
  url: () => string;
  evaluate: <T, Arg>(fn: (arg: Arg) => T, arg: Arg) => Promise<T>;
  locator: (selector: string) => {
    first: () => {
      innerText: (options?: { timeout: number }) => Promise<string>;
      click: (options: { timeout: number }) => Promise<void>;
      fill: (text: string, options: { timeout: number }) => Promise<void>;
      press: (key: string, options: { timeout: number }) => Promise<void>;
    };
  };
  screenshot: (options: { path: string; fullPage: boolean }) => Promise<void>;
  keyboard: {
    press: (key: string) => Promise<void>;
  };
  accessibility?: {
    snapshot: (options?: { interestingOnly?: boolean }) => Promise<AccessibilitySnapshotNode | null>;
  };
};

type PlaywrightRoute = {
  request: () => {
    url: () => string;
  };
  continue: () => Promise<void>;
  abort: (errorCode?: string) => Promise<void>;
};

interface AccessibilitySnapshotNode {
  name?: string;
  value?: string;
  children?: AccessibilitySnapshotNode[];
}
