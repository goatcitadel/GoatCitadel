import { afterEach, describe, expect, it } from "vitest";
import {
  FIRECRAWL_SEARCH_PAUSE_MS,
  FIRECRAWL_UNREACHABLE_COOLDOWN_MS,
  FirecrawlUnavailableError,
  firecrawlTrackedEndpointCountForTests,
  isFirecrawlConnectFailure,
  isFirecrawlCoolingDown,
  isFirecrawlSearchPaused,
  recordFirecrawlConnectFailure,
  recordFirecrawlSearch,
  recordFirecrawlSuccess,
  resetFirecrawlReachabilityForTests,
} from "./firecrawl-reachability.js";

const LOCAL = "http://127.0.0.1:3002";

describe("firecrawl reachability cooldown", () => {
  afterEach(() => {
    resetFirecrawlReachabilityForTests();
  });

  it("pauses a chat's searches after two misses in a row and asks again once the pause has run out", () => {
    const later = FIRECRAWL_SEARCH_PAUSE_MS + 5;
    recordFirecrawlSearch("one", "missed", 0);
    recordFirecrawlSearch("one", "found", 1);
    recordFirecrawlSearch("one", "missed", 2);
    expect(isFirecrawlSearchPaused("one", 3)).toBe(false);
    recordFirecrawlSearch("one", "missed", 4);
    expect(isFirecrawlSearchPaused("one", 5)).toBe(true);
    expect(isFirecrawlSearchPaused("two", 5)).toBe(false);
    expect(isFirecrawlCoolingDown("one", 5)).toBe(false);
    expect(isFirecrawlSearchPaused("one", later)).toBe(false);
    recordFirecrawlSearch("one", "missed", later);
    expect(isFirecrawlSearchPaused("one", later + 1)).toBe(false);
  });

  it("forgets the oldest chat's miss instead of remembering every chat", () => {
    recordFirecrawlSearch("first", "missed", 0);
    for (let chat = 0; chat < 100; chat += 1) recordFirecrawlSearch(`chat-${chat}`, "missed", 1);
    recordFirecrawlSearch("chat-99", "missed", 2);
    recordFirecrawlSearch("first", "missed", 2);
    expect(isFirecrawlSearchPaused("chat-99", 3)).toBe(true);
    expect(isFirecrawlSearchPaused("first", 3)).toBe(false);
  });

  it("does not count misses that lie further apart than the pause", () => {
    recordFirecrawlSearch("one", "missed", 0);
    recordFirecrawlSearch("one", "missed", FIRECRAWL_SEARCH_PAUSE_MS + 1);
    expect(isFirecrawlSearchPaused("one", FIRECRAWL_SEARCH_PAUSE_MS + 2)).toBe(false);
  });

  it("cools down for five minutes after a connect failure", () => {
    expect(FIRECRAWL_UNREACHABLE_COOLDOWN_MS).toBe(300_000);
    recordFirecrawlConnectFailure(LOCAL, 0);
    expect(isFirecrawlCoolingDown(LOCAL, 299_999)).toBe(true);
    expect(isFirecrawlCoolingDown(LOCAL, 300_000)).toBe(false);
  });

  it("clears an active cooldown on success", () => {
    recordFirecrawlConnectFailure(LOCAL, 0);
    recordFirecrawlSuccess(LOCAL);
    expect(isFirecrawlCoolingDown(LOCAL, 1)).toBe(false);
  });

  it("keys cooldowns per base URL and ignores trailing slashes", () => {
    recordFirecrawlConnectFailure(LOCAL, 0);
    expect(isFirecrawlCoolingDown("https://api.firecrawl.dev", 1)).toBe(false);
    expect(isFirecrawlCoolingDown(`${LOCAL}/`, 1)).toBe(true);
  });

  it("formats the unavailable error message with the host only", () => {
    const error = new FirecrawlUnavailableError(LOCAL);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Firecrawl at 127.0.0.1:3002 is unreachable; skipping it for 5 minutes.");
  });

  it("keeps userinfo, path, and query secrets out of the error message", () => {
    const error = new FirecrawlUnavailableError("https://user:secret@fc.example.com/v2?key=abc");
    expect(error.message).toContain("fc.example.com");
    expect(error.message).not.toContain("secret");
    expect(error.message).not.toContain("key=abc");
  });

  it("falls back to a generic label when the base URL does not parse", () => {
    const error = new FirecrawlUnavailableError("not a url");
    expect(error.message).toBe("Firecrawl at the configured endpoint is unreachable; skipping it for 5 minutes.");
  });

  it("drops an expired entry once a later failure is recorded", () => {
    recordFirecrawlConnectFailure("http://old.example.com", 0);
    expect(firecrawlTrackedEndpointCountForTests()).toBe(1);
    recordFirecrawlConnectFailure("http://new.example.com", FIRECRAWL_UNREACHABLE_COOLDOWN_MS + 1);
    expect(firecrawlTrackedEndpointCountForTests()).toBe(1);
  });

  it("drops an expired entry when it is checked", () => {
    recordFirecrawlConnectFailure(LOCAL, 0);
    expect(isFirecrawlCoolingDown(LOCAL, FIRECRAWL_UNREACHABLE_COOLDOWN_MS)).toBe(false);
    expect(firecrawlTrackedEndpointCountForTests()).toBe(0);
  });

  it("caps tracked endpoints, evicting the oldest", () => {
    for (let i = 0; i < 33; i += 1) {
      recordFirecrawlConnectFailure(`http://fc${i}.example.com`, i);
    }
    expect(firecrawlTrackedEndpointCountForTests()).toBe(32);
    expect(isFirecrawlCoolingDown("http://fc0.example.com", 100)).toBe(false);
    expect(isFirecrawlCoolingDown("http://fc32.example.com", 100)).toBe(true);
  });
});

describe("isFirecrawlConnectFailure", () => {
  it("matches the guard-wrapped refused connection (name TypeError, 'fetch failed', no cause)", () => {
    const wrapped = new Error("fetch failed");
    wrapped.name = "TypeError";
    expect(isFirecrawlConnectFailure(wrapped)).toBe(true);
  });

  it("matches the guard's own timeout only when timeouts count (the search endpoint)", () => {
    const timeout = new Error("fetchAllowlisted timed out");
    expect(isFirecrawlConnectFailure(timeout, undefined, { countTimeouts: true })).toBe(true);
    expect(isFirecrawlConnectFailure(timeout, undefined, { countTimeouts: false })).toBe(false);
    expect(isFirecrawlConnectFailure(timeout)).toBe(false);
  });

  it("matches the AbortSignal.timeout fallback (TimeoutError) only when timeouts count", () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    expect(isFirecrawlConnectFailure(timeout, undefined, { countTimeouts: true })).toBe(true);
    expect(isFirecrawlConnectFailure(timeout, undefined, { countTimeouts: false })).toBe(false);
  });

  it("matches a refused connection whether or not timeouts count", () => {
    const wrapped = new Error("fetch failed");
    wrapped.name = "TypeError";
    expect(isFirecrawlConnectFailure(wrapped, undefined, { countTimeouts: true })).toBe(true);
    expect(isFirecrawlConnectFailure(wrapped, undefined, { countTimeouts: false })).toBe(true);
  });

  it.each(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"])(
    "matches an unwrapped TypeError with cause.code %s",
    (code) => {
      const error = Object.assign(new TypeError("anything"), { cause: { code } });
      expect(isFirecrawlConnectFailure(error)).toBe(true);
    },
  );

  it("does not match an unrelated cause code", () => {
    const error = Object.assign(new TypeError("anything"), { cause: { code: "ERR_INVALID_URL" } });
    expect(isFirecrawlConnectFailure(error)).toBe(false);
  });

  it("does not match an HTTP status error", () => {
    expect(isFirecrawlConnectFailure(new Error("Firecrawl search failed (500 Internal Server Error)."))).toBe(false);
  });

  it("does not match non-errors", () => {
    expect(isFirecrawlConnectFailure("fetch failed")).toBe(false);
    expect(isFirecrawlConnectFailure(undefined)).toBe(false);
  });

  it("returns false when the caller signal is aborted, even for a connect-shaped error", () => {
    const controller = new AbortController();
    controller.abort(new Error("turn cancelled"));
    const wrapped = new Error("fetch failed");
    wrapped.name = "TypeError";
    expect(isFirecrawlConnectFailure(new Error("turn cancelled"), controller.signal)).toBe(false);
    expect(isFirecrawlConnectFailure(wrapped, controller.signal)).toBe(false);
    expect(
      isFirecrawlConnectFailure(new Error("fetchAllowlisted timed out"), controller.signal, { countTimeouts: true }),
    ).toBe(false);
  });

  it("still classifies a connect failure when the caller signal is not aborted", () => {
    const controller = new AbortController();
    expect(
      isFirecrawlConnectFailure(new Error("fetchAllowlisted timed out"), controller.signal, { countTimeouts: true }),
    ).toBe(true);
  });
});
