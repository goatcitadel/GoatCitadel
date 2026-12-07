import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ConflictError,
  HEARTBEAT_PERMISSION_PROFILE_ID,
  ValidationError,
  type IntegrationConnection,
} from "@goatcitadel/contracts";
import { Storage, createSqliteAsyncStorage, type AsyncStorage } from "@goatcitadel/storage";
import { GoogleWorkspaceOAuthService } from "./google-workspace-oauth-service.js";

const REDIRECT = "http://127.0.0.1:8787/api/v1/integrations/google/oauth/callback";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const GMAIL_SEND = "https://www.googleapis.com/auth/gmail.send";
const CALENDAR_READONLY = "https://www.googleapis.com/auth/calendar.events.readonly";

let rootDir: string;
let syncStorage: Storage;
let storage: AsyncStorage;

beforeAll(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-google-workspace-oauth-"));
  syncStorage = new Storage({
    dbPath: path.join(rootDir, "gateway.sqlite"),
    transcriptsDir: path.join(rootDir, "transcripts"),
    auditDir: path.join(rootDir, "audit"),
  });
  storage = createSqliteAsyncStorage(syncStorage);
}, 180_000); // One full SQLite migration replay.

afterAll(async () => {
  syncStorage?.close();
  await fs.rm(rootDir, { recursive: true, force: true });
});

class MemorySecretStore {
  public readonly secrets = new Map<string, string>();
  public available = true;
  public isAvailable() {
    return this.available;
  }
  public getSecret(account: string) {
    return this.secrets.get(account);
  }
  public setSecret(account: string, secret: string) {
    this.secrets.set(account, secret);
  }
  public deleteSecret(account: string) {
    this.secrets.delete(account);
  }
}

interface GoogleFake {
  fetch: ReturnType<typeof vi.fn>;
  tokenBodies: URLSearchParams[];
  revokeBodies: URLSearchParams[];
  /** What the token endpoint answers next. */
  nextToken: (body: URLSearchParams) => Response | Promise<Response>;
  revokeStatus: number;
  beforeRevoke?: () => Promise<void>;
}

function googleFake(): GoogleFake {
  const fake: GoogleFake = {
    tokenBodies: [],
    revokeBodies: [],
    revokeStatus: 200,
    nextToken: () => Response.json({ error: "unexpected" }, { status: 500 }),
    fetch: vi.fn(),
  };
  fake.fetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      fake.tokenBodies.push(body);
      return await fake.nextToken(body);
    }
    if (url === "https://oauth2.googleapis.com/revoke") {
      fake.revokeBodies.push(new URLSearchParams(String(init?.body)));
      await fake.beforeRevoke?.();
      return new Response(fake.revokeStatus === 200 ? "" : JSON.stringify({ error: "server_error" }), {
        status: fake.revokeStatus,
      });
    }
    if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
      return Response.json({ emailAddress: "operator@example.com" });
    }
    throw new Error(`Unexpected Google URL ${url}`);
  });
  return fake;
}

async function googleConnection(config: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  return await storage.integrationConnections.create({
    catalogId: "automation.gmail",
    kind: "automation",
    key: "gmail",
    label: "Google",
    status: "disconnected",
    config: { clientId: CLIENT_ID, gmailRead: true, ...config },
  });
}

function setup() {
  const secrets = new MemorySecretStore();
  const google = googleFake();
  const service = new GoogleWorkspaceOAuthService({
    secretStore: secrets,
    storage,
    fetchFn: google.fetch as unknown as typeof fetch,
    defaultRedirectUri: REDIRECT,
  });
  return { secrets, google, service };
}

/** Runs Connect Google end to end and returns the authorize URL Google would have shown. */
async function connect(
  ctx: ReturnType<typeof setup>,
  connectionId: string,
  capabilities: Parameters<GoogleWorkspaceOAuthService["start"]>[1]["capabilities"],
  grant: { scope: string; expiresIn?: number },
) {
  const flow = await ctx.service.start(connectionId, { capabilities, clientSecret: "GOCSPX-desktop-secret" });
  ctx.google.nextToken = () =>
    Response.json({
      access_token: "access-1",
      refresh_token: "refresh-1",
      expires_in: grant.expiresIn ?? 3600,
      scope: grant.scope,
      token_type: "Bearer",
    });
  const status = await ctx.service.complete(connectionId, { state: flow.state, code: "auth-code-1" });
  return { flow, status };
}

describe("Google Workspace sign-in", { timeout: 60_000 }, () => {
  it("rejects oversized Gmail searches and preserves a query at the limit", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY });
    const query = "a".repeat(512);
    const request = {
      toolName: "gmail.read",
      agentId: "assistant",
      sessionId: "s",
      workspaceId: "default",
      args: { connectionId: connection.connectionId, query },
    };
    expect((await ctx.service.normalizeToolRequest(request)).args.query).toBe(query);
    await expect(
      ctx.service.normalizeToolRequest({ ...request, args: { ...request.args, query: query + " is:unread" } }),
    ).rejects.toThrow(/Gmail query is too long/);
  });
  it("applies saved Gmail switches and scopes to background trigger reads", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY });
    const saved = await storage.integrationConnections.get(connection.connectionId);
    await storage.integrationConnections.update(connection.connectionId, { workspaceId: "mail-workspace" });
    const input = { connectionId: connection.connectionId, workspaceId: "mail-workspace", requestContent: true };
    const { revision } = await storage.integrationConnections.get(connection.connectionId);
    const initial = await ctx.service.resolveGmailTriggerAccess({ ...input, expectedConnectionRevision: revision });
    await expect(ctx.service.getGmailTriggerReview(connection.connectionId, revision)).resolves.toEqual({
      accountLabel: expect.any(String),
    });
    await expect(ctx.service.getGmailTriggerReview(connection.connectionId, "stale-review")).resolves.toBeUndefined();
    await expect(
      ctx.service.resolveGmailTriggerAccess({ ...input, expectedConnectionRevision: "stale-review" }),
    ).rejects.toThrow(/reviewed Gmail connection changed/);
    expect(initial).toMatchObject({ fullContent: false, accessToken: "access-1", signInId: expect.any(String) });
    await expect(ctx.service.resolveGmailTriggerAccess({ ...input, workspaceId: "foreign" })).rejects.toThrow(
      /not available/,
    );
    await storage.integrationConnections.update(connection.connectionId, {
      config: { ...saved.config, gmailContentRead: true },
    });
    await expect(
      ctx.service.resolveGmailTriggerAccess({ ...input, signInId: initial.signInId }),
    ).resolves.toMatchObject({ fullContent: true });
    await expect(ctx.service.resolveGmailTriggerAccess({ ...input, signInId: "replaced-sign-in" })).rejects.toThrow(
      /sign-in changed/,
    );
    await storage.integrationConnections.update(connection.connectionId, {
      config: { ...saved.config, gmailRead: false, gmailContentRead: true },
    });
    await expect(ctx.service.resolveGmailTriggerAccess({ ...input, signInId: initial.signInId })).rejects.toThrow(
      /Search Gmail is turned off/,
    );
  });

  it("keeps full-message reads opt-in and requires both grants for replies and draft sends", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read", "gmail.send"], {
      scope: `${GMAIL_READONLY} ${GMAIL_SEND}`,
    });
    const request = {
      toolName: "gmail.get_message",
      agentId: "assistant",
      sessionId: "s",
      workspaceId: "default",
      args: { connectionId: connection.connectionId, messageId: "m" },
    };
    await expect(ctx.service.normalizeToolRequest(request)).rejects.toThrow(/Read complete Gmail messages/);
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.reply" }),
    ).rejects.toThrow(/Read complete Gmail messages/);
    await connect(ctx, connection.connectionId, ["gmail.content", "gmail.drafts"], {
      scope: `${GMAIL_READONLY} https://www.googleapis.com/auth/gmail.compose`,
    });
    expect((await ctx.service.normalizeToolRequest(request)).googleReadSignInId).toBeTruthy();
    const direct = await ctx.service.normalizeToolRequest({
      ...request,
      args: { ...request.args, __gcSafety: { verified: false, confirmed: false, enforced: true } },
    });
    expect(direct.args).not.toHaveProperty("__gcSafety");
    expect(direct.googleReadSignInId).toBeTruthy();
    expect(await ctx.service.normalizeToolRequest(direct)).toEqual(direct);
    // A broader compose grant technically permits sending, but the Send Gmail switch stays off.
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.send_draft" }),
    ).rejects.toThrow(/Send Gmail is turned off/);
    await connect(ctx, connection.connectionId, ["gmail.content"], { scope: GMAIL_READONLY });
    await expect(ctx.service.normalizeToolRequest(direct)).rejects.toThrow(/Google sign-in changed/);
    await expect(
      ctx.service.resolveToolAccessToken({
        connectionId: connection.connectionId,
        toolName: direct.toolName,
        signInId: direct.googleReadSignInId,
      }),
    ).rejects.toThrow(/Google sign-in changed/);
  });
  it("binds a Chat action that names no account to the only eligible connection", async () => {
    // The action schemas leave connectionId optional, so the model may omit it.
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.drafts"], {
      scope: "https://www.googleapis.com/auth/gmail.compose",
    });
    const request = {
      toolName: "gmail.save_draft",
      agentId: "assistant",
      sessionId: "chat-test",
      turnId: "turn-test",
      workspaceId: "default",
      args: { to: ["plumber@example.com"], subject: "Quote", bodyText: "Hello" },
    };
    const bound = await ctx.service.normalizeToolRequest(request);
    expect(bound.args).toEqual({ ...request.args, connectionId: connection.connectionId });
    expect(bound.googleReadSignInId).toEqual(expect.any(String));
  });
  it("never binds an omitted account to another workspace's or a reauth-needed connection", async () => {
    const draft = {
      toolName: "gmail.save_draft",
      agentId: "assistant",
      sessionId: "chat-test",
      turnId: "turn-test",
      workspaceId: "default",
      args: { to: ["plumber@example.com"], subject: "Quote", bodyText: "Hello" },
    };
    for (const change of [{ workspaceId: "other-workspace" }, { status: "error" as const }]) {
      const ctx = setup();
      const connection = await googleConnection();
      await connect(ctx, connection.connectionId, ["gmail.drafts"], {
        scope: "https://www.googleapis.com/auth/gmail.compose",
      });
      await storage.integrationConnections.update(connection.connectionId, change);
      await expect(ctx.service.normalizeToolRequest(draft)).rejects.toThrow(/Connect Google and enable/);
      await storage.integrationConnections.update(connection.connectionId, { status: "disconnected", enabled: false });
    }
  });
  it("with two accounts, binds only the named one or fails, never the other", async () => {
    const ctx = setup();
    const named = await googleConnection();
    const other = await googleConnection();
    await connect(ctx, named.connectionId, ["gmail.content"], { scope: GMAIL_READONLY });
    await connect(ctx, other.connectionId, ["gmail.drafts"], {
      scope: "https://www.googleapis.com/auth/gmail.compose",
    });
    const draft = {
      toolName: "gmail.save_draft",
      agentId: "assistant",
      sessionId: "chat-test",
      turnId: "turn-test",
      workspaceId: "default",
      args: { to: ["plumber@example.com"], subject: "Quote", bodyText: "Hello" },
    };
    // The named account cannot save drafts: fail rather than fall through to the account that can.
    await expect(
      ctx.service.normalizeToolRequest({ ...draft, args: { ...draft.args, connectionId: named.connectionId } }),
    ).rejects.toThrow(/Connect Google and enable/);
    // Both can save drafts and none is named: ask for one instead of guessing.
    await connect(ctx, named.connectionId, ["gmail.drafts"], {
      scope: "https://www.googleapis.com/auth/gmail.compose",
    });
    await expect(ctx.service.normalizeToolRequest(draft)).rejects.toThrow(/More than one Google account/);
    const bound = await ctx.service.normalizeToolRequest({
      ...draft,
      args: { ...draft.args, connectionId: named.connectionId },
    });
    expect(bound.args.connectionId).toBe(named.connectionId);
  });
  it("tells a scheduled heartbeat read to name its account", async () => {
    const ctx = setup();
    const connection = await googleConnection({ calendarRead: true });
    await connect(ctx, connection.connectionId, ["calendar.read"], { scope: CALENDAR_READONLY });
    const request = {
      toolName: "calendar.list",
      agentId: "assistant",
      sessionId: "heartbeat",
      turnId: "turn-heartbeat",
      workspaceId: "default",
      policyContext: { permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID },
      args: { fromIso: "2026-11-17T20:00:00-08:00", toIso: "2026-11-17T21:00:00-08:00" },
    };
    await expect(ctx.service.normalizeToolRequest(request as never)).rejects.toThrow(
      /Scheduled runs do not pick a Google account/,
    );
  });
  it("repairs a Calendar read with legacy date fields and binds it to the only eligible sign-in", async () => {
    const ctx = setup();
    const connection = await googleConnection({ calendarRead: true });
    await connect(ctx, connection.connectionId, ["calendar.read"], { scope: CALENDAR_READONLY });
    const request = {
      toolName: "calendar.list",
      agentId: "assistant",
      sessionId: "chat-test",
      turnId: "turn-test",
      workspaceId: "default",
      args: { timeMin: "2026-11-17T20:00:00-08:00", timeMax: "2026-11-17T21:00:00-08:00", maxResults: 2 },
    };
    const repaired = await ctx.service.normalizeToolRequest(request);
    expect(repaired.args).toEqual({
      connectionId: connection.connectionId,
      fromIso: request.args.timeMin,
      toIso: request.args.timeMax,
      maxResults: 2,
    });
    expect(repaired.googleReadSignInId).toEqual(expect.any(String));
    await expect(
      ctx.service.normalizeToolRequest({
        ...request,
        args: { ...request.args, fromIso: request.args.timeMax },
      }),
    ).rejects.toThrow(/fromIso/);

    await connect(ctx, connection.connectionId, ["calendar.read"], { scope: CALENDAR_READONLY });
    await expect(
      ctx.service.resolveToolAccessToken({
        toolName: request.toolName,
        connectionId: connection.connectionId,
        signInId: repaired.googleReadSignInId,
      }),
    ).rejects.toThrow(/Google sign-in changed/);

    const otherAccount = await googleConnection({ calendarRead: true });
    await connect(ctx, otherAccount.connectionId, ["calendar.read"], { scope: CALENDAR_READONLY });
    await expect(ctx.service.normalizeToolRequest(request)).rejects.toThrow(/More than one Google account/);
  });

  it("asks Google for exactly the reviewed scopes, with PKCE S256 and a loopback redirect, and keeps the client secret in the keychain", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    const flow = await ctx.service.start(connection.connectionId, {
      capabilities: ["calendar.read", "gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    const url = new URL(flow.authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(`${GMAIL_READONLY} ${CALENDAR_READONLY}`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe(flow.state);
    expect(flow.capabilities).toEqual(["gmail.read", "calendar.read"]);
    expect([...ctx.secrets.secrets.entries()]).toEqual([
      [`integration:google-workspace:${connection.connectionId}:client-secret`, "GOCSPX-desktop-secret"],
    ]);
    expect(JSON.stringify(await storage.integrationConnections.get(connection.connectionId))).not.toContain("GOCSPX");
    expect(ctx.google.fetch).not.toHaveBeenCalled();
  });

  it("refuses to start without a client ID, a client secret, a capability, or on another kind of connection", async () => {
    const ctx = setup();
    const noClient = await googleConnection({ clientId: "" });
    await expect(ctx.service.start(noClient.connectionId, { capabilities: ["gmail.read"] })).rejects.toThrow(
      /OAuth client ID/,
    );
    const noSecret = await googleConnection();
    await expect(ctx.service.start(noSecret.connectionId, { capabilities: ["gmail.read"] })).rejects.toThrow(
      /client secret/,
    );
    await expect(
      ctx.service.start(noSecret.connectionId, { capabilities: [], clientSecret: "GOCSPX-x" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const slack = await storage.integrationConnections.create({
      catalogId: "channel.slack",
      kind: "channel",
      key: "slack",
      label: "Slack",
      config: { clientId: CLIENT_ID },
    });
    await expect(ctx.service.getStatus(slack.connectionId)).rejects.toThrow(/only available on a Gmail/);
  });

  it("exchanges the code with the PKCE verifier, keeps tokens out of config and the ledger, and turns on only what Google granted", async () => {
    const ctx = setup();
    const connection = await googleConnection({ calendarRead: false });
    const { flow, status } = await connect(ctx, connection.connectionId, ["gmail.read", "calendar.read"], {
      // The operator unticked Calendar on Google's consent page.
      scope: GMAIL_READONLY,
    });

    const exchange = ctx.google.tokenBodies[0]!;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code")).toBe("auth-code-1");
    expect(exchange.get("client_id")).toBe(CLIENT_ID);
    expect(exchange.get("client_secret")).toBe("GOCSPX-desktop-secret");
    expect(exchange.get("redirect_uri")).toBe(REDIRECT);
    const challenge = createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url");
    expect(challenge).toBe(new URL(flow.authorizeUrl).searchParams.get("code_challenge"));

    expect(status).toMatchObject({ connected: true, requiresReauth: false, accountLabel: "operator@example.com" });
    expect(status.capabilities.find((item) => item.capability === "gmail.read")).toMatchObject({
      enabled: true,
      granted: true,
    });
    expect(status.capabilities.find((item) => item.capability === "calendar.read")).toMatchObject({
      enabled: false,
      granted: false,
    });
    const saved = await storage.integrationConnections.get(connection.connectionId);
    expect(saved).toMatchObject({ status: "connected", config: { gmailRead: true, calendarRead: false } });
    const credential = JSON.parse(
      ctx.secrets.secrets.get(`integration:google-workspace:${connection.connectionId}:oauth`)!,
    );
    expect(credential).toMatchObject({
      refreshToken: "refresh-1",
      accessToken: "access-1",
      grantedScopes: [GMAIL_READONLY],
    });
    expect(JSON.stringify(saved)).not.toMatch(/access-1|refresh-1|auth-code-1/);

    const runs = await storage.externalSideEffectRuns.listByConnection(connection.connectionId, {});
    expect(runs.map((run) => [run.boundary, run.actionId, run.status])).toEqual([
      ["google_oauth_token", "authorization_code", "completed"],
    ]);
    expect(JSON.stringify(runs)).not.toMatch(/access-1|refresh-1|auth-code-1|GOCSPX|code_verifier/);

    // The state is single use: a replayed or late code never reaches Google again.
    await expect(
      ctx.service.complete(connection.connectionId, { state: flow.state, code: "auth-code-1" }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(ctx.google.tokenBodies).toHaveLength(1);
  });

  it("refreshes an expiring token once for concurrent tool calls and keeps using the stored one until then", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY, expiresIn: 60 });
    ctx.google.nextToken = () => Response.json({ access_token: "access-2", expires_in: 3600, scope: GMAIL_READONLY });

    const [first, second] = await Promise.all([
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.read" }),
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.read" }),
    ]);
    expect([first, second]).toEqual(["access-2", "access-2"]);
    const refreshes = ctx.google.tokenBodies.filter((body) => body.get("grant_type") === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.get("refresh_token")).toBe("refresh-1");
    expect(refreshes[0]!.get("client_secret")).toBe("GOCSPX-desktop-secret");

    // Fresh for an hour now: no further request.
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).resolves.toBe("access-2");
    expect(ctx.google.tokenBodies).toHaveLength(2);
    const credential = JSON.parse(
      ctx.secrets.secrets.get(`integration:google-workspace:${connection.connectionId}:oauth`)!,
    );
    expect(credential).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-1" });
    const runs = await storage.externalSideEffectRuns.listByConnection(connection.connectionId, {});
    expect(runs.map((run) => run.actionId).sort()).toEqual(["authorization_code", "refresh_token"]);
  });

  it("marks the sign-in for renewal when Google refuses a refresh, and stops asking Google until it is reconnected", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY, expiresIn: 1 });
    ctx.google.nextToken = () =>
      Response.json(
        { error: "invalid_grant", error_description: "Token has been expired or revoked." },
        { status: 400 },
      );

    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: Google refused to renew the sign-in \(invalid_grant/,
    );
    expect(await ctx.service.getStatus(connection.connectionId)).toMatchObject({
      connected: false,
      requiresReauth: true,
    });
    const requests = ctx.google.fetch.mock.calls.length;
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: Google sign-in needs to be renewed/,
    );
    expect(ctx.google.fetch.mock.calls.length).toBe(requests);
  });

  it("gates every tool on its capability switch and Google's grant before returning a token", async () => {
    const ctx = setup();
    const connection = await googleConnection({ gmailSend: true, calendarWrite: false });
    await connect(ctx, connection.connectionId, ["gmail.read", "gmail.send"], { scope: GMAIL_READONLY });
    const requests = ctx.google.fetch.mock.calls.length;

    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.read" }),
    ).resolves.toBe("access-1");
    // Requested and switched on, but unticked at Google.
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.send" }),
    ).rejects.toThrow(/^blocked: Send Gmail is turned off/);
    await storage.integrationConnections.update(connection.connectionId, {
      config: { ...(await storage.integrationConnections.get(connection.connectionId)).config, gmailSend: true },
    });
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "gmail.send" }),
    ).rejects.toThrow(
      new RegExp(`^blocked: Google did not grant Send Gmail \\(${GMAIL_SEND.replace(/\./g, "\\.")}\\)`),
    );
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "calendar.create_event" }),
    ).rejects.toThrow(/^blocked: Change Calendar events is turned off/);
    await expect(
      ctx.service.resolveToolAccessToken({ connectionId: connection.connectionId, toolName: "slack.send" }),
    ).rejects.toThrow(/^blocked: slack\.send is not a Google Workspace tool/);
    const other = await googleConnection();
    await expect(ctx.service.resolveAccessToken(other.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: Google sign-in is missing/,
    );
    await storage.integrationConnections.update(connection.connectionId, {
      config: {
        ...(await storage.integrationConnections.get(connection.connectionId)).config,
        clientId: "9999999999-other.apps.googleusercontent.com",
      },
    });
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: Google sign-in needs to be renewed/,
    );
    expect(ctx.google.fetch.mock.calls.length).toBe(requests);
  });

  it("revokes the grant at Google on Disconnect and always removes the local sign-in", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY });

    const result = await ctx.service.disconnect(connection.connectionId);
    expect(ctx.google.revokeBodies.map((body) => body.get("token"))).toEqual(["refresh-1"]);
    expect(result).toMatchObject({ revoked: true, status: { connected: false, requiresReauth: false } });
    expect(ctx.secrets.secrets.has(`integration:google-workspace:${connection.connectionId}:oauth`)).toBe(false);
    // The client secret stays so the operator can connect again.
    expect(ctx.secrets.secrets.has(`integration:google-workspace:${connection.connectionId}:client-secret`)).toBe(true);
    expect(await storage.integrationConnections.get(connection.connectionId)).toMatchObject({ status: "disconnected" });
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: Google sign-in is missing/,
    );

    await connect(ctx, connection.connectionId, ["gmail.read"], { scope: GMAIL_READONLY });
    ctx.google.revokeStatus = 503;
    const unconfirmed = await ctx.service.disconnect(connection.connectionId);
    expect(unconfirmed.revoked).toBe(false);
    expect(unconfirmed.message).toMatch(/did not confirm the revocation/);
    expect(ctx.secrets.secrets.has(`integration:google-workspace:${connection.connectionId}:oauth`)).toBe(false);
    const runs = await storage.externalSideEffectRuns.listByConnection(connection.connectionId, {});
    expect(runs.filter((run) => run.actionId === "revoke")).toHaveLength(2);
  });

  it("uses a saved redirect override only when it is this loopback callback", async () => {
    const ctx = setup();
    const custom = "http://localhost:9000/api/v1/integrations/google/oauth/callback";
    const loopback = await googleConnection({ redirectUri: custom });
    const remote = await googleConnection({
      redirectUri: "https://evil.example/api/v1/integrations/google/oauth/callback",
    });
    const otherPath = await googleConnection({ redirectUri: "http://127.0.0.1:9000/elsewhere" });
    expect((await ctx.service.getStatus(loopback.connectionId)).redirectUri).toBe(custom);
    expect((await ctx.service.getStatus(remote.connectionId)).redirectUri).toBe(REDIRECT);
    expect((await ctx.service.getStatus(otherPath.connectionId)).redirectUri).toBe(REDIRECT);
  });

  it("reports a leftover pasted access token as ignored and needs the OS keychain to connect", async () => {
    const ctx = setup();
    const connection = await googleConnection({ accessToken: "ya29.pasted" });
    expect(await ctx.service.getStatus(connection.connectionId)).toMatchObject({
      legacyAccessTokenConfigured: true,
      connected: false,
      clientSecretSource: "none",
    });
    ctx.secrets.available = false;
    await expect(
      ctx.service.start(connection.connectionId, { capabilities: ["gmail.read"], clientSecret: "GOCSPX-x" }),
    ).rejects.toThrow(/OS keychain/);
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "gmail.read")).rejects.toThrow(
      /^blocked: The OS keychain/,
    );
  });

  it("restores the previous connection settings when credential persistence fails", async () => {
    const ctx = setup();
    const { connectionId } = await googleConnection();
    const first = await ctx.service.start(connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    ctx.google.nextToken = () =>
      Response.json({ access_token: "old-access", refresh_token: "old-refresh", scope: GMAIL_READONLY });
    await ctx.service.complete(connectionId, { state: first.state, code: "first" });
    const before = await storage.integrationConnections.get(connectionId);

    const second = await ctx.service.start(connectionId, { capabilities: ["calendar.read"] });
    ctx.google.nextToken = () =>
      Response.json({ access_token: "new-access", refresh_token: "new-refresh", scope: CALENDAR_READONLY });
    const failure = new Error("keychain write failed");
    vi.spyOn(ctx.secrets, "setSecret").mockImplementationOnce(() => {
      throw failure;
    });

    await expect(ctx.service.complete(connectionId, { state: second.state, code: "second" })).rejects.toBe(failure);
    expect(await storage.integrationConnections.get(connectionId)).toMatchObject({
      status: before.status,
      config: before.config,
    });
    await expect(ctx.service.resolveAccessToken(connectionId, "gmail.read")).resolves.toBe("old-access");
  });

  it("preserves a newer connection revision when credential persistence fails", async () => {
    const ctx = setup();
    const { connectionId } = await googleConnection();
    const flow = await ctx.service.start(connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    ctx.google.nextToken = () =>
      Response.json({ access_token: "new-access", refresh_token: "new-refresh", scope: GMAIL_READONLY });
    const failure = new Error("keychain write failed");
    vi.spyOn(ctx.secrets, "setSecret").mockImplementationOnce(() => {
      throw failure;
    });
    const connections = syncStorage.integrationConnections;
    const update = connections.update.bind(connections);
    const newerClientId = "newer-desktop.apps.googleusercontent.com";
    const updateSpy = vi.spyOn(connections, "update").mockImplementationOnce((id, input) => {
      const updated = update(id, input);
      update(id, {
        expectedRevision: updated.revision,
        status: "disconnected",
        config: { ...updated.config, clientId: newerClientId, gmailRead: false },
      });
      return updated;
    });

    try {
      await expect(ctx.service.complete(connectionId, { state: flow.state, code: "callback" })).rejects.toMatchObject({
        name: "AggregateError",
        errors: [failure, expect.any(Error)],
      });
    } finally {
      updateSpy.mockRestore();
    }
    expect(await storage.integrationConnections.get(connectionId)).toMatchObject({
      status: "disconnected",
      config: { clientId: newerClientId, gmailRead: false },
    });
  });

  it("leaves the connection disconnected when its client ID changes during exchange", async () => {
    const ctx = setup();
    const { connectionId } = await googleConnection();
    const flow = await ctx.service.start(connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    ctx.google.nextToken = async () => {
      const connection = await storage.integrationConnections.get(connectionId);
      await storage.integrationConnections.update(connectionId, {
        config: { ...connection.config, clientId: "9999999999-other.apps.googleusercontent.com" },
      });
      return Response.json({ access_token: "access", refresh_token: "refresh", scope: GMAIL_READONLY });
    };

    await expect(ctx.service.complete(connectionId, { state: flow.state, code: "first" })).rejects.toThrow(
      /OAuth client ID changed/u,
    );
    expect(await storage.integrationConnections.get(connectionId)).toMatchObject({ status: "disconnected" });
    expect(await ctx.service.getStatus(connectionId)).toMatchObject({ connected: false, requiresReauth: false });
  });

  it("keeps a newer sign-in when an older token exchange completes last", async () => {
    const ctx = setup();
    const { connectionId } = await googleConnection();
    const first = await ctx.service.start(connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    const exchanged = Promise.withResolvers<void>();
    const olderToken = Promise.withResolvers<Response>();
    ctx.google.nextToken = (body) => {
      if (body.get("code") === "first") {
        exchanged.resolve();
        return olderToken.promise;
      }
      return Response.json({ access_token: "new", refresh_token: "new", scope: GMAIL_READONLY });
    };
    const older = ctx.service.complete(connectionId, { state: first.state, code: "first" });
    const rejected = expect(older).rejects.toThrow(/newer Google sign-in/u);
    await exchanged.promise;
    const second = await ctx.service.start(connectionId, { capabilities: ["gmail.read"] });
    await ctx.service.complete(connectionId, { state: second.state, code: "second" });
    olderToken.resolve(Response.json({ access_token: "old", refresh_token: "old", scope: GMAIL_READONLY }));
    await rejected;
    await ctx.service.disconnect(connectionId);
    expect(ctx.google.revokeBodies.map((body) => body.get("token"))).toEqual(["new"]);
  });

  it("waits for revocation before starting a reconnect on the same connection", async () => {
    const ctx = setup();
    const { connectionId } = await googleConnection();
    const first = await ctx.service.start(connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    ctx.google.nextToken = () => Response.json({ access_token: "old", refresh_token: "old", scope: GMAIL_READONLY });
    await ctx.service.complete(connectionId, { state: first.state, code: "first" });
    const revoking = Promise.withResolvers<void>();
    const finishRevocation = Promise.withResolvers<void>();
    ctx.google.beforeRevoke = () => {
      revoking.resolve();
      return finishRevocation.promise;
    };
    const disconnected = ctx.service.disconnect(connectionId);
    await revoking.promise;
    const started = vi.fn();
    const reconnect = ctx.service.start(connectionId, { capabilities: ["gmail.read"] }).then((flow) => {
      started();
      return flow;
    });
    try {
      expect(await ctx.service.getStatus(connectionId)).toMatchObject({ connected: false });
      expect(started).not.toHaveBeenCalled();
    } finally {
      finishRevocation.resolve();
    }
    await disconnected;
    const second = await reconnect;
    ctx.google.nextToken = () => Response.json({ access_token: "new", refresh_token: "new", scope: GMAIL_READONLY });
    await expect(ctx.service.complete(connectionId, { state: second.state, code: "second" })).resolves.toMatchObject({
      connected: true,
    });
    expect(ctx.google.revokeBodies.map((body) => body.get("token"))).toEqual(["old"]);
  });

  it("does not let a Connect that was pending or already talking to Google undo a Disconnect", async () => {
    const ctx = setup();
    const connection = await googleConnection();
    const oauthAccount = `integration:google-workspace:${connection.connectionId}:oauth`;

    // Pending: the Google page is still open when the operator disconnects.
    const pending = await ctx.service.start(connection.connectionId, {
      capabilities: ["gmail.read"],
      clientSecret: "GOCSPX-desktop-secret",
    });
    await ctx.service.disconnect(connection.connectionId);
    await expect(
      ctx.service.complete(connection.connectionId, { state: pending.state, code: "late-code" }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(ctx.google.tokenBodies).toHaveLength(0);

    // In flight: Disconnect lands while Google is answering the code exchange.
    const inFlight = await ctx.service.start(connection.connectionId, { capabilities: ["gmail.read"] });
    ctx.google.nextToken = async () => {
      await ctx.service.disconnect(connection.connectionId);
      return Response.json({
        access_token: "access-late",
        refresh_token: "refresh-late",
        expires_in: 3600,
        scope: GMAIL_READONLY,
      });
    };
    await expect(
      ctx.service.complete(connection.connectionId, { state: inFlight.state, code: "auth-code-2" }),
    ).rejects.toThrow(/disconnected before this sign-in finished, so nothing was saved and Google ended the new grant/);
    expect(ctx.secrets.secrets.has(oauthAccount)).toBe(false);
    expect(ctx.google.revokeBodies.map((body) => body.get("token"))).toEqual(["refresh-late"]);
    expect(await storage.integrationConnections.get(connection.connectionId)).toMatchObject({ status: "disconnected" });
  });

  it("re-checks the caller's capability when a reconnect replaces the sign-in during a refresh", async () => {
    const ctx = setup();
    const connection = await googleConnection({ gmailRead: false, calendarRead: true });
    const oauthAccount = `integration:google-workspace:${connection.connectionId}:oauth`;
    await connect(ctx, connection.connectionId, ["calendar.read"], { scope: CALENDAR_READONLY, expiresIn: 1 });
    const calendarEvents = "https://www.googleapis.com/auth/calendar.events";
    ctx.google.nextToken = async () => {
      // While the refresh is out, the operator reconnects with Create Calendar events only.
      const replaced = JSON.parse(ctx.secrets.secrets.get(oauthAccount)!);
      ctx.secrets.secrets.set(
        oauthAccount,
        JSON.stringify({
          ...replaced,
          accessToken: "access-reconnected",
          refreshToken: "refresh-reconnected",
          grantedScopes: [calendarEvents],
          expiresAt: Date.now() + 3_600_000,
        }),
      );
      const current = await storage.integrationConnections.get(connection.connectionId);
      await storage.integrationConnections.update(connection.connectionId, {
        config: { ...current.config, calendarRead: false, calendarWrite: true },
      });
      return Response.json({ access_token: "access-stale-refresh", expires_in: 3600, scope: CALENDAR_READONLY });
    };

    // calendar.events would permit listing, but Read Calendar events is now switched off.
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "calendar.read")).rejects.toThrow(
      /^blocked: Read Calendar events is turned off/,
    );
    // The replacement sign-in still serves what it does allow, and the stale refresh was not saved over it.
    await expect(ctx.service.resolveAccessToken(connection.connectionId, "calendar.write")).resolves.toBe(
      "access-reconnected",
    );
    expect(JSON.parse(ctx.secrets.secrets.get(oauthAccount)!).refreshToken).toBe("refresh-reconnected");
  });
});
