import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildGatewayHeaders,
  buildGatewayUrl,
  captureMutationAttempt,
  clearGatewayAuthState,
  consumeGatewayAccessBootstrapFromLocation,
  getGatewayApiBaseUrl,
  getGatewayAuthStorageMode,
  getGatewayAccessRevision,
  subscribeGatewayAccessChange,
  normalizeGatewayBaseUrl,
  persistGatewayAuthState,
  preflightGatewayAccess,
  readGatewayAuthHeaders,
  readStoredGatewayAuthState,
  request,
  runUiAction,
  setGatewayAuthStorageMode,
  subscribeGatewayAuthRejection,
} from "./client-core";
import { ApiRequestError } from "./http-internal";
import { setGatewayCallerScope } from "./access-scope";
import { withFreshReads } from "./fresh-reads";

class MemoryStorage implements Storage {
  private items = new Map<string, string>();

  get length() {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

function installWindow(href = "http://localhost:5173/") {
  const location = new URL(href);
  const win = {
    location,
    sessionStorage: new MemoryStorage(),
    localStorage: new MemoryStorage(),
    history: {
      replaceState: vi.fn((_state: unknown, _title: string, next: string) => {
        const nextUrl = new URL(next, location.origin);
        location.pathname = nextUrl.pathname;
        location.search = nextUrl.search;
        location.hash = nextUrl.hash;
      }),
    },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: win,
  });
  return win;
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

describe("client-core", () => {
  it("notifies after partial persistence and preserves the later storage error", () => {
    const win = installWindow();
    const failure = new Error("storage unavailable");
    const changed = vi.fn(() => readStoredGatewayAuthState()?.mode);
    const unsubscribe = subscribeGatewayAccessChange(changed);
    const revision = getGatewayAccessRevision();
    vi.spyOn(win.localStorage, "setItem").mockImplementation(() => {
      throw failure;
    });
    expect(() => persistGatewayAuthState({ mode: "token", token: "fixture" })).toThrow(failure);
    unsubscribe();
    expect(getGatewayAccessRevision()).toBe(revision + 1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.results[0]?.value).toBe("token");
  });
  it("notifies after partial clearing and preserves the later storage error", () => {
    const win = installWindow();
    persistGatewayAuthState({ mode: "token", token: "fixture" });
    const failure = new Error("storage unavailable");
    const changed = vi.fn(() => readStoredGatewayAuthState()?.mode);
    const unsubscribe = subscribeGatewayAccessChange(changed);
    const revision = getGatewayAccessRevision();
    vi.spyOn(win.localStorage, "removeItem").mockImplementation(() => {
      throw failure;
    });
    expect(() => clearGatewayAuthState()).toThrow(failure);
    unsubscribe();
    expect(getGatewayAccessRevision()).toBe(revision + 1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.results[0]?.value).not.toBe("token");
  });
  it("publishes only a nonsecret revision on custody changes and observes storage between reader mounts", () => {
    const win = installWindow();
    let onStorage!: (event: { key: string | null }) => void;
    Object.assign(win, {
      addEventListener: vi.fn((_name, listener) => {
        onStorage = listener;
      }),
      removeEventListener: vi.fn(),
    });
    const initial = getGatewayAccessRevision();
    const changed = vi.fn();
    const unsubscribe = subscribeGatewayAccessChange(changed);
    persistGatewayAuthState({ mode: "none" });
    expect(getGatewayAccessRevision()).toBe(initial + 1);
    clearGatewayAuthState();
    expect(getGatewayAccessRevision()).toBe(initial + 2);
    expect(changed.mock.calls).toEqual([[], []]);
    unsubscribe();
    onStorage({ key: "goatcitadel.gateway.auth" });
    expect(getGatewayAccessRevision()).toBe(initial + 3);
    expect(changed).toHaveBeenCalledTimes(2);
    onStorage({ key: "unrelated-preference" });
    expect(getGatewayAccessRevision()).toBe(initial + 3);
  });
  beforeEach(() => {
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "uuid-1") });
    vi.stubGlobal("btoa", (value: string) => Buffer.from(value, "utf8").toString("base64"));
    installWindow();
  });

  afterEach(() => {
    setGatewayCallerScope("");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([200, 400])("keeps unsent template searches out of exported diagnostics on HTTP %i", async (status) => {
    const { buildDevDiagnosticsBundle, clearClientDiagnostics } = await import("../state/dev-diagnostics-store");
    const { searchPromptPackTemplates } = await import("./prompt-packs");
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(status === 200 ? { items: [] } : { error: "invalid" }, { status }),
    );
    vi.stubGlobal("fetch", fetchMock);
    clearClientDiagnostics();
    const draft = "unsent-draft-fixture " + "a".repeat(256);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const pending = searchPromptPackTemplates(draft);
    if (status === 200) await expect(pending).resolves.toEqual({ items: [] });
    else await expect(pending).rejects.toMatchObject({ status });
    const bundle = JSON.stringify(buildDevDiagnosticsBundle());
    expect(bundle).toContain("/api/v1/prompt-packs/templates/search");
    expect(bundle).not.toContain("unsent-draft-fixture");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(new URL(url).search).toBe("");
    expect(init.method).toBe("POST");
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(JSON.parse(init.body)).toEqual({ q: draft.slice(0, 256) });
  });

  it("normalizes gateway URLs and builds request headers", () => {
    expect(normalizeGatewayBaseUrl(" http://localhost:8787/// ")).toBe("http://localhost:8787");
    expect(buildGatewayUrl("api/v1/health", "http://localhost:8787/")).toBe("http://localhost:8787/api/v1/health");
    expect(getGatewayApiBaseUrl()).toBeTruthy();

    expect(buildGatewayHeaders("/api/v1/chat/messages", "GET", "corr-1")).toMatchObject({
      "Content-Type": "application/json",
      "x-goatcitadel-correlation-id": "corr-1",
      "x-goatcitadel-origin-surface": "chat",
    });
    expect(buildGatewayHeaders("/api/v1/mcp/tools", "POST", "corr-2")).toMatchObject({
      "Idempotency-Key": "uuid-1",
      "x-goatcitadel-browser-intent": "mutation",
      "x-goatcitadel-origin-surface": "mcp",
    });
    expect(buildGatewayHeaders("/api/v1/voice/status", "DELETE", "corr-4")).toMatchObject({
      "x-goatcitadel-origin-surface": "voice",
    });
    expect(buildGatewayHeaders("/api/v1/integrations/catalog", "PATCH", "corr-5", { "X-Test": "yes" })).toMatchObject({
      "X-Test": "yes",
      "x-goatcitadel-origin-surface": "integrations",
    });
  });

  it("persists, migrates, sanitizes, and clears gateway auth state", () => {
    expect(getGatewayAuthStorageMode()).toBe("session");
    setGatewayAuthStorageMode("persistent");
    expect(getGatewayAuthStorageMode()).toBe("persistent");

    persistGatewayAuthState({ mode: "token", token: " token ", tokenQueryParam: "access_token" }, "persistent");
    expect(readStoredGatewayAuthState()).toEqual({
      mode: "token",
      token: "token",
      tokenQueryParam: "access_token",
    });
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({ Authorization: "Bearer token" });

    persistGatewayAuthState({ mode: "basic", username: "user", password: " pass " });
    expect(readStoredGatewayAuthState()).toMatchObject({ mode: "basic", username: "user" });
    expect(readStoredGatewayAuthState()).not.toHaveProperty("password");
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({
      Authorization: `Basic ${Buffer.from("user:pass", "utf8").toString("base64")}`,
    });

    window.localStorage.removeItem("goatcitadel.gateway.auth");
    setGatewayAuthStorageMode("persistent");
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).not.toContain("pass");
    setGatewayAuthStorageMode("session");
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).toBeNull();

    persistGatewayAuthState({ token: " fallback-token " });
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({ Authorization: "Bearer fallback-token" });

    persistGatewayAuthState({ mode: "none" });
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({});

    window.sessionStorage.clear();
    window.localStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ token: " legacy-token ", extra: "ignored", tokenQueryParam: "" }),
    );
    window.localStorage.setItem("goatcitadel.gateway.auth.storageMode", "session");
    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(window.sessionStorage.getItem("goatcitadel.gateway.auth")).toBeNull();
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).toBeNull();

    window.sessionStorage.clear();
    window.localStorage.setItem("goatcitadel.gateway.auth.storageMode", "persistent");
    window.localStorage.setItem("goatcitadel.gateway.auth", JSON.stringify({ mode: "token", token: " keep-local " }));
    expect(readStoredGatewayAuthState()).toMatchObject({ token: "keep-local" });
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).toContain("keep-local");

    window.sessionStorage.clear();
    window.localStorage.setItem("goatcitadel.gateway.auth", "{bad local json");
    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).toBeNull();

    window.sessionStorage.clear();
    window.localStorage.setItem("goatcitadel.gateway.auth.storageMode", "persistent");
    window.localStorage.setItem(
      "goatcitadel.gateway.auth",
      JSON.stringify({ mode: "basic", username: "user", password: "old-secret" }),
    );
    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(window.localStorage.getItem("goatcitadel.gateway.auth")).toBeNull();

    window.sessionStorage.setItem("goatcitadel.gateway.auth", "[]");
    expect(readStoredGatewayAuthState()).toBeUndefined();

    window.sessionStorage.setItem("goatcitadel.gateway.auth", "{bad json");
    expect(readStoredGatewayAuthState()).toBeUndefined();

    persistGatewayAuthState({ mode: "token", token: "to-clear" }, "session");
    window.localStorage.setItem("goatcitadel.shell.last-route", "/settings");
    clearGatewayAuthState();
    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(window.localStorage.getItem("goatcitadel.shell.last-route")).toBeNull();
  });

  it("clears stored credentials and reports gateway-auth 401 responses", async () => {
    persistGatewayAuthState({ mode: "token", token: "stale-token" }, "persistent");
    const listener = vi.fn();
    const unsubscribe = subscribeGatewayAuthRejection(listener);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized", authMode: "token" }, { status: 401 }));

    await expect(request("/api/v1/dashboard/state")).rejects.toMatchObject({ status: 401 });

    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(listener).toHaveBeenCalledWith({
      authMode: "token",
      path: "/api/v1/dashboard/state",
      status: 401,
      hadStoredAuth: true,
    });
    unsubscribe();
  });

  it("reports missing credentials separately from rejected stored credentials", async () => {
    clearGatewayAuthState();
    const listener = vi.fn();
    const unsubscribe = subscribeGatewayAuthRejection(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "Unauthorized", authMode: "basic" }, { status: 401 })),
    );
    await expect(request("/api/v1/auth/current")).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledWith({
      authMode: "basic",
      path: "/api/v1/auth/current",
      status: 401,
      hadStoredAuth: false,
    });
    unsubscribe();
  });

  it("does not invalidate gateway access for route-level 401 responses", async () => {
    persistGatewayAuthState({ mode: "token", token: "current-token" }, "session");
    const listener = vi.fn();
    const unsubscribe = subscribeGatewayAuthRejection(listener);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "A specific operator is required" }, { status: 401 }));

    await expect(request("/api/v1/specialized-action")).rejects.toMatchObject({ status: 401 });

    expect(readStoredGatewayAuthState()).toMatchObject({ token: "current-token" });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("consumes one-time bootstrap tokens from the URL fragment", () => {
    installWindow("http://localhost:5173/app#state=ok&access_token=one-time");
    const result = consumeGatewayAccessBootstrapFromLocation();
    expect(result).toEqual({ consumed: true, source: "fragment" });
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({ Authorization: "Bearer one-time" });
    expect(window.location.hash).toBe("#state=ok");

    installWindow("http://localhost:5173/app#state=ok");
    expect(consumeGatewayAccessBootstrapFromLocation()).toEqual({ consumed: false });

    installWindow("http://localhost:5173/app");
    expect(consumeGatewayAccessBootstrapFromLocation()).toEqual({ consumed: false });

    installWindow("http://localhost:5173/app#access_token=%20%20");
    expect(consumeGatewayAccessBootstrapFromLocation()).toEqual({ consumed: false });
  });

  it("wraps UI actions with success and error metadata", async () => {
    await expect(runUiAction(async () => "ok")).resolves.toMatchObject({ state: "success", data: "ok" });
    await expect(
      runUiAction(async () => {
        throw new Error("failed action");
      }),
    ).resolves.toMatchObject({ state: "error", error: "failed action" });
  });

  it("sends JSON requests, unwraps API envelopes, and reports HTTP/network errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(
          { success: true, data: { answer: 42 } },
          { headers: { "x-goatcitadel-correlation-id": "corr-from-server" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(request<{ answer: number }>("/api/v1/chat/messages", { method: "POST", body: "{}" })).resolves.toEqual(
      {
        answer: 42,
      },
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({
        "x-goatcitadel-origin-surface": "chat",
        "x-goatcitadel-browser-intent": "mutation",
      }),
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "auth required", authMode: "token" }, { status: 401 }));
    await expect(request("/api/v1/settings")).rejects.toMatchObject({
      kind: "http",
      status: 401,
      authMode: "token",
    });

    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(request("/api/v1/settings", { method: "POST" })).rejects.toMatchObject({
      kind: "network",
      method: "POST",
    });

    fetchMock.mockResolvedValueOnce(new Response("{not json", { status: 200 }));
    await expect(request("/api/v1/settings", { method: "POST" })).rejects.toMatchObject({
      kind: "protocol",
      method: "POST",
    });
  });

  it("omits Content-Type on body-less requests so Fastify never parses an empty JSON body", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({ success: true, data: { ok: true } })));
    vi.stubGlobal("fetch", fetchMock);

    // Body-less POST (e.g. POST /api/v1/mason/sessions): claiming a JSON body
    // that does not exist makes Fastify reject the request with 400
    // FST_ERR_CTP_EMPTY_JSON_BODY before the route handler runs.
    await request("/api/v1/mason/sessions", { method: "POST" });
    const bodylessHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(bodylessHeaders["Content-Type"]).toBeUndefined();
    expect(bodylessHeaders["Idempotency-Key"]).toBe("uuid-1");
    expect(bodylessHeaders["x-goatcitadel-browser-intent"]).toBe("mutation");

    await request("/api/v1/mason/draft", { method: "POST", body: "{}" });
    const jsonHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(jsonHeaders["Content-Type"]).toBe("application/json");
  });

  it("gives up on a stalled read with a network error instead of loading forever, without retrying", async () => {
    // Accepts the request, then never answers until the signal aborts it.
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(request("/api/v1/stalled", { timeoutMs: 20 })).rejects.toMatchObject({
      kind: "network",
      method: "GET",
      message: expect.stringContaining("no response within"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The caller's own cancel still surfaces as a cancel, not a timeout.
    const caller = new AbortController();
    const cancelled = request("/api/v1/stalled", { signal: caller.signal });
    caller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  });

  it("limits reads by default but leaves mutations and an explicit 0 unlimited", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({ success: true, data: { ok: true } })));
    vi.stubGlobal("fetch", fetchMock);

    await request("/api/v1/x");
    await request("/api/v1/x", { method: "POST", body: "{}" });
    await request("/api/v1/x", { timeoutMs: 0 });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBeUndefined();
    expect(fetchMock.mock.calls[2]?.[1]?.signal).toBeUndefined();
    await expect(request("/api/v1/x", { timeoutMs: -1 })).rejects.toThrow(/timeout/i);

    // A read with its own timeout never joins another caller's in-flight read.
    fetchMock.mockClear();
    await Promise.all([request("/api/v1/y"), request("/api/v1/y", { timeoutMs: 0 }), request("/api/v1/y")]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends an owner-chosen attempt key as the Idempotency-Key of a mutation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { ok: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const attemptKey = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    await request("/api/v1/secrets/providers/openai", { method: "POST", body: "{}", attemptKey });
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)["Idempotency-Key"]).toBe(attemptKey);
  });

  it("refuses a malformed attempt key or one on a read, before dispatch", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { ok: true } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(request("/api/v1/x", { method: "POST", body: "{}", attemptKey: "not-a-uuid" })).rejects.toThrow(
      /attempt key/i,
    );
    await expect(
      request("/api/v1/x", { method: "GET", attemptKey: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" }),
    ).rejects.toThrow(/attempt key/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("captures the key, method and path of the first mutation a dispatch issues, even when the reply is lost", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const seen: unknown[] = [];
    const dispatch = captureMutationAttempt(
      () => request("/api/v1/secrets/providers/openai?storage=env", { method: "POST", body: "{}" }),
      (attempt) => seen.push(attempt),
    );
    await expect(dispatch).rejects.toBeInstanceOf(ApiRequestError);
    const sentKey = (fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)["Idempotency-Key"];
    expect(seen).toEqual([
      {
        attemptKey: sentKey,
        method: "POST",
        path: "/api/v1/secrets/providers/openai",
        installation: getGatewayApiBaseUrl(),
      },
    ]);
  });

  it("never coalesces a read issued inside a fresh-read scope with an older in-flight read", async () => {
    let resolveFirst!: (value: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
      .mockImplementation(async () => jsonResponse({ success: true, data: { fresh: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const older = request("/api/v1/settings");
    const fresh = await withFreshReads(() => request<{ fresh: boolean }>("/api/v1/settings"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fresh).toEqual({ fresh: true });
    resolveFirst(jsonResponse({ success: true, data: { fresh: false } }));
    await older;
  });

  it("captures only one synchronous mutation, never a read, and nothing after the dispatch returns", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ success: true, data: { ok: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const seen: Array<{ method: string; path: string }> = [];
    await captureMutationAttempt(
      () => {
        void request("/api/v1/settings");
        const first = request("/api/v1/settings", { method: "PATCH", body: "{}" });
        const second = request("/api/v1/llm/config", { method: "PATCH", body: "{}" });
        return Promise.all([first, second]);
      },
      (attempt) => seen.push(attempt),
    );
    await request("/api/v1/settings", { method: "PATCH", body: "{}" });
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["PATCH /api/v1/settings"]);
  });

  it("reports an owner-chosen attempt key unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { ok: true } })));
    const attemptKey = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    const seen: Array<{ attemptKey: string }> = [];
    await captureMutationAttempt(
      () => request("/api/v1/settings", { method: "PATCH", body: "{}", attemptKey }),
      (attempt) => seen.push(attempt),
    );
    expect(seen).toEqual([expect.objectContaining({ attemptKey })]);
  });

  it("does not let generic request headers override gateway-controlled headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { ok: true } }));
    vi.stubGlobal("fetch", fetchMock);

    await request("/api/v1/chat/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer caller",
        "Content-Type": "text/plain",
        "Idempotency-Key": "caller-key",
        "x-goatcitadel-browser-intent": "caller-intent",
        "x-goatcitadel-correlation-id": "caller-correlation",
        "X-Test": "yes",
      },
      body: "{}",
    });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers).toMatchObject({
      "Content-Type": "application/json",
      "Idempotency-Key": "uuid-1",
      "x-goatcitadel-browser-intent": "mutation",
      "x-goatcitadel-correlation-id": "uuid-1",
      "x-goatcitadel-origin-surface": "chat",
      "X-Test": "yes",
    });
    expect(headers.Authorization).toBeUndefined();
  });

  it("does not dispatch a request whose caller already canceled it", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Navigation canceled", "AbortError");
    controller.abort(reason);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(request("/api/v1/canceled", { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry a canceled request or replace its cancellation reason", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Navigation canceled", "AbortError");
    const fetchMock = vi.fn().mockImplementation(async () => {
      controller.abort(reason);
      throw reason;
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(request("/api/v1/canceled-in-flight", { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("cancels the retry delay immediately without issuing another request", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = new DOMException("Navigation canceled", "AbortError");
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: "busy" }, { status: 503 }));
      vi.stubGlobal("fetch", fetchMock);
      const pending = request("/api/v1/canceled-retry", { signal: controller.signal });
      const rejected = expect(pending).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(250);
      await rejected;
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries safe requests after transient HTTP and network failures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "busy" }, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ok: true } }))
      .mockRejectedValueOnce(new Error("temporary offline"))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ok: "network" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(request<{ ok: boolean }>("/api/v1/settings")).resolves.toEqual({ ok: true });
    await expect(request<{ ok: string }>("/api/v1/settings")).resolves.toEqual({ ok: "network" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("preflights gateway access into ready, auth, unreachable, and misconfigured states", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: { completed: true } }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "ready",
      onboardingState: { completed: true },
      startupTiming: { outcome: "ready" },
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "no", authMode: "basic" }, { status: 401 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "needs-auth",
      message: "Gateway authentication is required before Mission Control can connect.",
      rejectedStoredAuth: false,
      bootstrapTokenRejected: false,
      authMode: "basic",
    });

    persistGatewayAuthState({ mode: "token", token: "expired" });
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "no", authMode: "token" }, { status: 401 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "needs-auth",
      rejectedStoredAuth: true,
      bootstrapTokenRejected: false,
      authMode: "token",
    });
    expect(readStoredGatewayAuthState()).toBeUndefined();

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "bad bootstrap", authMode: "token" }, { status: 403 }));
    await expect(preflightGatewayAccess({ bootstrap: { consumed: true, source: "fragment" } })).resolves.toMatchObject({
      status: "needs-auth",
      bootstrapTokenRejected: true,
      rejectedStoredAuth: false,
    });

    fetchMock.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "unreachable",
      rejectedStoredAuth: false,
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "missing route" }, { status: 404 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "misconfigured",
      message: "Gateway startup endpoints are unavailable. Check the Mission Control gateway URL.",
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: "server auth misconfigured", authMode: "basic" }, { status: 500 }),
    );
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "misconfigured",
      message: "server auth misconfigured",
      authMode: "basic",
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ notError: true }, { status: 500 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "misconfigured",
      message: "Gateway auth is configured incorrectly on the server.",
    });

    fetchMock.mockResolvedValueOnce(new Response("plain failure", { status: 418 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "misconfigured",
      message: expect.stringContaining("plain failure"),
    });

    fetchMock.mockResolvedValueOnce(jsonResponse([], { status: 400 }));
    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "misconfigured",
      message: expect.stringContaining("API error 400"),
    });
  });

  it("leaves server-side auth helpers inert when window is unavailable", () => {
    Reflect.deleteProperty(globalThis, "window");
    setGatewayAuthStorageMode("persistent");
    persistGatewayAuthState({ mode: "token", token: "x" }, "persistent");
    clearGatewayAuthState();
    expect(getGatewayAuthStorageMode()).toBe("session");
    expect(readStoredGatewayAuthState()).toBeUndefined();
    expect(readGatewayAuthHeaders("/api/v1/test")).toEqual({});
    expect(consumeGatewayAccessBootstrapFromLocation()).toEqual({ consumed: false });

    const error = new ApiRequestError("x", { kind: "http", method: "GET", path: "/x", status: 400 });
    expect(error.kind).toBe("http");
  });

  it("preflights without performance timing support", async () => {
    vi.stubGlobal("performance", undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { completed: false } })));

    await expect(preflightGatewayAccess()).resolves.toMatchObject({
      status: "ready",
      startupTiming: { outcome: "ready" },
    });
  });

  it("coalesces concurrent identical GET requests into a single fetch", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);

    const first = request<{ ok: boolean }>("/api/v1/coalesce/concurrent");
    const second = request<{ ok: boolean }>("/api/v1/coalesce/concurrent");

    // Both callers share one in-flight network request.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolvers.forEach((resolve) => resolve(jsonResponse({ success: true, data: { ok: true } })));
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not coalesce GET requests across an auth state change", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);

    // Fired while unauthenticated; stays in flight.
    const unauthenticated = request<{ ok: boolean }>("/api/v1/coalesce/auth-change");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // User signs in while the first request is still pending.
    persistGatewayAuthState({ mode: "token", token: "session-token" }, "persistent");

    // Same path, now authenticated — must NOT receive the unauthenticated in-flight promise.
    const authenticated = request<{ ok: boolean }>("/api/v1/coalesce/auth-change");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const secondHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBeUndefined();
    expect(secondHeaders.Authorization).toBe("Bearer session-token");

    resolvers.forEach((resolve) => resolve(jsonResponse({ success: true, data: { ok: true } })));
    await expect(unauthenticated).rejects.toMatchObject({ kind: "protocol" });
    await expect(authenticated).resolves.toEqual({ ok: true });
  });

  it.each([false, true])(
    "does not share pending reads across server caller custody changes (returning=%s)",
    async (returning) => {
      const resolvers: Array<(response: Response) => void> = [];
      const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
      vi.stubGlobal("fetch", fetchMock);
      setGatewayCallerScope("caller-a");
      const old = request<{ caller: string }>("/api/v1/coalesce/caller-change");
      const oldResult = expect(old).rejects.toMatchObject({ kind: "protocol" });
      setGatewayCallerScope("caller-b");
      if (returning) setGatewayCallerScope("caller-a");
      const current = request<{ caller: string }>("/api/v1/coalesce/caller-change");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      resolvers[0]!(jsonResponse({ caller: "old" }));
      resolvers[1]!(jsonResponse({ caller: "current" }));
      await oldResult;
      await expect(current).resolves.toEqual({ caller: "current" });
      setGatewayCallerScope("");
    },
  );

  it("rejects old caller data when custody changes during body decoding", async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let finish!: (body: string) => void;
    const response = jsonResponse({});
    vi.spyOn(response, "text").mockImplementation(() => {
      enter();
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    setGatewayCallerScope("caller-a");
    const old = request("/api/v1/coalesce/body-custody");
    const rejected = expect(old).rejects.toMatchObject({ kind: "protocol" });
    await entered;
    setGatewayCallerScope("caller-b");
    finish(JSON.stringify({ caller: "old" }));
    await rejected;
  });

  it("does not retire current access when an old caller receives an authentication rejection", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    setGatewayCallerScope("caller-a");
    const rejection = vi.fn();
    const unsubscribe = subscribeGatewayAuthRejection(rejection);
    const revision = getGatewayAccessRevision();
    try {
      const old = request("/api/v1/coalesce/stale-auth");
      const rejected = expect(old).rejects.toMatchObject({ status: 401 });
      setGatewayCallerScope("caller-b");
      finish(jsonResponse({ error: "Authentication required", authMode: "token" }, { status: 401 }));
      await rejected;
      expect(rejection).not.toHaveBeenCalled();
      expect(getGatewayAccessRevision()).toBe(revision);
    } finally {
      unsubscribe();
    }
  });

  it("honors cancellation while a successful response body is decoding", async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let finish!: (body: string) => void;
    const response = jsonResponse({});
    vi.spyOn(response, "text").mockImplementation(() => {
      enter();
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const controller = new AbortController();
    const pending = request("/api/v1/coalesce/body-cancel", { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await entered;
    controller.abort();
    finish(JSON.stringify({ ok: true }));
    await rejected;
  });

  it("clears the coalescing entry once a GET settles so later calls re-fetch", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { seq: 1 } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { seq: 2 } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(request<{ seq: number }>("/api/v1/coalesce/sequential")).resolves.toEqual({ seq: 1 });
    await expect(request<{ seq: number }>("/api/v1/coalesce/sequential")).resolves.toEqual({ seq: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("request without AbortSignal.any", () => {
  const stalledFetch = () =>
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
  const realAny = (AbortSignal as { any?: unknown }).any;
  const realTimeout = AbortSignal.timeout;

  beforeEach(() => {
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "uuid-1") });
    vi.stubGlobal("btoa", (value: string) => Buffer.from(value, "utf8").toString("base64"));
    installWindow();
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
  });

  afterEach(() => {
    Object.defineProperty(AbortSignal, "any", { value: realAny, configurable: true, writable: true });
    Object.defineProperty(AbortSignal, "timeout", { value: realTimeout, configurable: true, writable: true });
    setGatewayCallerScope("");
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resolves a GET that carries a caller signal", async () => {
    expect((AbortSignal as { any?: unknown }).any).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { ok: true } })));
    const caller = new AbortController();
    await expect(request("/api/v1/any-free", { signal: caller.signal })).resolves.toEqual({ ok: true });
  });

  it("surfaces a caller abort mid-fetch as an AbortError, not a network error", async () => {
    vi.stubGlobal("fetch", stalledFetch());
    const caller = new AbortController();
    const pending = request("/api/v1/any-free-abort", { signal: caller.signal });
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("still surfaces the 30 s timeout as a timed-out network error", async () => {
    vi.useFakeTimers();
    // Node's AbortSignal.timeout runs on an internal timer the fake clock cannot advance, so drive it from setTimeout.
    Object.defineProperty(AbortSignal, "timeout", {
      configurable: true,
      writable: true,
      value: (ms: number) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
        return controller.signal;
      },
    });
    vi.stubGlobal("fetch", stalledFetch());
    const caller = new AbortController();
    const pending = request("/api/v1/any-free-timeout", { signal: caller.signal });
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "network",
      message: expect.stringContaining("no response within 30 s"),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it("leaves no listeners on a long-lived caller signal after 20 GETs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => jsonResponse({ success: true, data: { ok: true } })),
    );
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    for (let i = 0; i < 20; i += 1) {
      await request(`/api/v1/any-free-leak/${i}`, { signal: caller.signal });
    }
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });

  it("rejects an already-aborted caller signal up front with its reason and adds no listeners", async () => {
    const fetchMock = stalledFetch();
    vi.stubGlobal("fetch", fetchMock);
    const reason = new DOMException("The caller gave up.", "AbortError");
    const caller = new AbortController();
    caller.abort(reason);
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    await expect(request("/api/v1/any-free-preaborted", { signal: caller.signal })).rejects.toBe(reason);
    const sent = fetchMock.mock.calls[0]?.[1]?.signal;
    if (sent) expect(sent.reason).toBe(reason);
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
