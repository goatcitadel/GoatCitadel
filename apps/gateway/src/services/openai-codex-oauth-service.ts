import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ConflictError, type LlmProviderOAuthProblem, type LlmProviderOAuthStatus } from "@goatcitadel/contracts";
import { SecretStoreService, SecretStoreUnavailableError } from "./secret-store-service.js";
import { readBoundedResponseText } from "./bounded-response-reader.js";
import { codexSignInProblem } from "./openai-codex-sign-in-problem.js";

const OPENAI_CODEX_PROVIDER_ID = "openai-codex";
const OPENAI_AUTH_BASE_URL = "https://auth.openai.com";
const OPENAI_CODEX_AUTHORIZE_URL = `${OPENAI_AUTH_BASE_URL}/oauth/authorize`;
const OPENAI_CODEX_TOKEN_URL = `${OPENAI_AUTH_BASE_URL}/oauth/token`;
const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_CODEX_OAUTH_TIMEOUT_MS = 15 * 60_000;
const OPENAI_CODEX_OAUTH_DEFAULT_INTERVAL_MS = 5_000;
const OPENAI_CODEX_OAUTH_MIN_INTERVAL_MS = 1_000;
const OPENAI_CODEX_CALLBACK_HOST = "127.0.0.1";
const OPENAI_CODEX_CALLBACK_PORT = 1455;
const OPENAI_CODEX_CALLBACK_PATH = "/auth/callback";
const OPENAI_CODEX_OAUTH_ACCOUNT = "provider:openai-codex:oauth";
const OPENAI_CODEX_REFRESH_SKEW_MS = 60_000;
const OPENAI_CODEX_TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const OPENAI_CODEX_SCOPE = "openid profile email offline_access";
const OPENAI_CODEX_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_CODEX_PROFILE_CLAIM = "https://api.openai.com/profile";

export interface OpenAICodexOAuthStatus extends LlmProviderOAuthStatus {
  providerId: typeof OPENAI_CODEX_PROVIDER_ID;
  /** Whether this computer has a keychain. `problem` says whether reading it worked. */
  available: boolean;
}

interface PublicStatusSnapshot {
  status?: OpenAICodexOAuthStatus;
  pending?: Promise<OpenAICodexOAuthStatus>;
}

interface StartupStatusScope {
  statuses?: WeakMap<OpenAICodexOAuthService, PublicStatusSnapshot>;
  recordCredentialRead?: (durationMs: number) => void;
}

const startupStatusScope = new AsyncLocalStorage<StartupStatusScope>();

/** Share the live public status within one read batch. Credential use stays with its owner. */
export async function withCodexStartupStatusSnapshot<T>(
  read: () => Promise<T>,
  recordCredentialRead?: (durationMs: number) => void,
): Promise<T> {
  const scope: StartupStatusScope = { statuses: new WeakMap(), recordCredentialRead };
  try {
    return await startupStatusScope.run(scope, read);
  } finally {
    scope.statuses = undefined;
    scope.recordCredentialRead = undefined;
  }
}

export interface OpenAICodexDeviceStartResponse {
  flowId: string;
  providerId: typeof OPENAI_CODEX_PROVIDER_ID;
  verificationUrl: string;
  userCode?: string;
  expiresAt: string;
  pollAfterMs: number;
}

export interface OpenAICodexDevicePollResponse {
  flowId: string;
  providerId: typeof OPENAI_CODEX_PROVIDER_ID;
  status: "pending" | "connected" | "expired" | "failed";
  retryAfterMs?: number;
  accountLabel?: string;
  expiresAt?: string;
  requiresReauth?: boolean;
  error?: string;
}

interface OpenAICodexCallbackConfig {
  host: string;
  port: number;
  path: string;
  redirectUri: string;
}

interface PendingDeviceFlow {
  codeVerifier: string;
  state: string;
  credentialAccount: string;
  idempotencyKey?: string;
  verificationUrl: string;
  authorizationCode?: string;
  error?: string;
  expiresAt: number;
  intervalMs: number;
}

interface OpenAICodexOAuthCredential {
  accessToken: string;
  refreshToken: string;
  expiresAt?: number;
  accountLabel?: string;
  updatedAt: number;
  requiresReauth?: boolean;
}

/** One answer of the keychain. A "damaged" record is there, but holds no complete sign-in. */
type KeychainAnswer = OpenAICodexOAuthCredential | "nothing" | "damaged" | "failed";

/** What the answers add up to. Without a problem and without a credential, nobody has signed in. */
interface SignInReading {
  credential?: OpenAICodexOAuthCredential;
  problem?: LlmProviderOAuthProblem["kind"];
}

interface OAuthTokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

export class OpenAICodexOAuthService {
  private readonly pendingFlows = new Map<string, PendingDeviceFlow>();
  private readonly inflightRefreshes = new Map<string, Promise<string>>();
  private readonly callbackConfig: OpenAICodexCallbackConfig;
  private callbackServer: Server | null = null;
  private callbackServerStart: Promise<void> | null = null;
  /** Goes up with every write, so a read that overlapped one is not trusted. */
  private credentialRevision = 0;
  /**
   * What the canonical record last showed, with the blocking answer that still has to be confirmed. It never stands in
   * for a credential: every model request reads that again.
   */
  private lastStatus?: { status: OpenAICodexOAuthStatus; readAt: number; doubt?: KeychainAnswer };

  public constructor(
    private readonly secretStore: SecretStoreService,
    private readonly fetchFn: typeof fetch = fetch,
    callbackOptions: Partial<OpenAICodexCallbackConfig> = {},
  ) {
    const port = callbackOptions.port ?? OPENAI_CODEX_CALLBACK_PORT;
    const path = callbackOptions.path ?? OPENAI_CODEX_CALLBACK_PATH;
    this.callbackConfig = {
      host: callbackOptions.host ?? OPENAI_CODEX_CALLBACK_HOST,
      port,
      path,
      redirectUri: callbackOptions.redirectUri ?? `http://localhost:${port}${path}`,
    };
  }

  /** A hint for synchronous tool discovery only. Never authorizes dispatch. */
  public hasKnownConnection(): boolean {
    return this.lastStatus?.status.connected ?? false;
  }

  /** For callers that accept a status up to `maxAgeMs` old. Unlike `getStatus` it seldom has to wait for the keychain. */
  public getRecentStatus(maxAgeMs: number): OpenAICodexOAuthStatus {
    const last = this.lastStatus;
    // A failed read is often over at once, so it is never the answer to a later question.
    const recent =
      last?.status.available && last.status.problem?.kind !== "unreadable" && Date.now() - last.readAt < maxAgeMs;
    return recent ? { ...last.status } : this.getStatus();
  }

  public getStatus(credentialAccount = OPENAI_CODEX_OAUTH_ACCOUNT, sameAccountOnly = false): OpenAICodexOAuthStatus {
    const snapshot =
      credentialAccount === OPENAI_CODEX_OAUTH_ACCOUNT && !sameAccountOnly ? this.getPublicStatusSnapshot() : undefined;
    if (snapshot?.status) return { ...snapshot.status };

    const status = this.projectStatus(this.readForStatus(credentialAccount), sameAccountOnly);
    if (snapshot) snapshot.status = { ...status };
    return status;
  }

  /** Load the public status before entering the synchronous configuration projection. */
  public withPublicStatusSnapshot<T>(read: () => T | Promise<T>): Promise<T> {
    const project = async () => {
      const snapshot = this.getPublicStatusSnapshot();
      if (snapshot && !snapshot.status) {
        const status = await (snapshot.pending ??= this.readPublicStatus());
        snapshot.status ??= status;
      }
      return read();
    };
    return startupStatusScope.getStore()?.statuses ? project() : withCodexStartupStatusSnapshot(project);
  }

  private getPublicStatusSnapshot(): PublicStatusSnapshot | undefined {
    const statuses = startupStatusScope.getStore()?.statuses;
    if (!statuses) return undefined;
    let snapshot = statuses.get(this);
    if (!snapshot) {
      snapshot = {};
      statuses.set(this, snapshot);
    }
    return snapshot;
  }

  private async readPublicStatus(): Promise<OpenAICodexOAuthStatus> {
    const started = performance.now();
    const reading = await this.readForUse(OPENAI_CODEX_OAUTH_ACCOUNT);
    if (reading.problem !== "no_keychain") {
      startupStatusScope.getStore()?.recordCredentialRead?.(performance.now() - started);
    }
    return this.projectStatus(reading);
  }

  /** Keeps what a read of the canonical record showed, and hands the reading on. */
  private remember(account: string, reading: SignInReading, doubt?: KeychainAnswer): SignInReading {
    if (account === OPENAI_CODEX_OAUTH_ACCOUNT) {
      this.lastStatus = { status: this.projectStatus(reading), readAt: Date.now(), doubt };
    }
    return reading;
  }

  private projectStatus({ credential, problem }: SignInReading, sameAccountOnly = false): OpenAICodexOAuthStatus {
    return {
      providerId: OPENAI_CODEX_PROVIDER_ID,
      available: problem !== "no_keychain",
      connected: Boolean(credential && !problem && (!sameAccountOnly || this.isSameAccount(credential.accessToken))),
      accountLabel: credential?.accountLabel,
      expiresAt: credential?.expiresAt ? new Date(credential.expiresAt).toISOString() : undefined,
      requiresReauth: problem === "unusable" || undefined,
      problem: problem && codexSignInProblem(problem),
    };
  }

  public async startDeviceFlow(
    options: {
      credentialAccount?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<OpenAICodexDeviceStartResponse> {
    this.assertKeychainAvailable();
    this.purgeExpiredPendingFlows();
    await this.ensureCallbackServer();

    const credentialAccount = options.credentialAccount ?? OPENAI_CODEX_OAUTH_ACCOUNT;
    const idempotencyKey = options.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      for (const [flowId, flow] of this.pendingFlows) {
        if (flow.idempotencyKey === idempotencyKey && flow.credentialAccount === credentialAccount) {
          return this.projectPendingFlow(flowId, flow);
        }
      }
    }

    const flowId = randomUUID();
    const state = randomBytes(16).toString("hex");
    const pkce = createPkcePair();
    const expiresAt = Date.now() + OPENAI_CODEX_OAUTH_TIMEOUT_MS;

    const verificationUrl = this.buildAuthorizationUrl({ state, codeChallenge: pkce.challenge });
    this.pendingFlows.set(flowId, {
      codeVerifier: pkce.verifier,
      state,
      credentialAccount,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      verificationUrl,
      expiresAt,
      intervalMs: OPENAI_CODEX_OAUTH_DEFAULT_INTERVAL_MS,
    });

    return {
      flowId,
      providerId: OPENAI_CODEX_PROVIDER_ID,
      verificationUrl,
      expiresAt: new Date(expiresAt).toISOString(),
      pollAfterMs: OPENAI_CODEX_OAUTH_DEFAULT_INTERVAL_MS,
    };
  }

  public async pollDeviceFlow(
    flowId: string,
    options: { expectedCredentialAccount?: string } = {},
  ): Promise<OpenAICodexDevicePollResponse> {
    this.assertKeychainAvailable();
    this.purgeExpiredPendingFlows();
    const flow = this.pendingFlows.get(flowId);
    if (!flow) {
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "expired",
        requiresReauth: true,
      };
    }
    if (options.expectedCredentialAccount && flow.credentialAccount !== options.expectedCredentialAccount) {
      throw new ConflictError({
        code: "WRITE_CONFLICT",
        message: "OpenAI Codex OAuth flow is not bound to this credential owner.",
      });
    }
    if (Date.now() >= flow.expiresAt) {
      this.pendingFlows.delete(flowId);
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "expired",
        requiresReauth: true,
      };
    }
    if (flow.error) {
      this.pendingFlows.delete(flowId);
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "failed",
        requiresReauth: true,
        error: flow.error,
      };
    }
    if (!flow.authorizationCode) {
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "pending",
        retryAfterMs: resolveNextPollDelayMs(flow.intervalMs, flow.expiresAt),
      };
    }

    try {
      const credential = await this.exchangeAuthorizationCode(flow.authorizationCode, flow.codeVerifier);
      this.saveCredential(credential, flow.credentialAccount);
      this.pendingFlows.delete(flowId);
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "connected",
        accountLabel: credential.accountLabel,
        expiresAt: credential.expiresAt ? new Date(credential.expiresAt).toISOString() : undefined,
      };
    } catch (error) {
      this.pendingFlows.delete(flowId);
      return {
        flowId,
        providerId: OPENAI_CODEX_PROVIDER_ID,
        status: "failed",
        requiresReauth: true,
        error: (error as Error).message,
      };
    }
  }

  public deleteCredential(credentialAccount = OPENAI_CODEX_OAUTH_ACCOUNT): OpenAICodexOAuthStatus {
    this.assertKeychainAvailable();
    this.removeCredential(credentialAccount);
    return this.getStatus(credentialAccount);
  }

  private isSameAccount(accessToken: string): boolean {
    const activeToken = this.readCredential(OPENAI_CODEX_OAUTH_ACCOUNT).credential?.accessToken;
    const active = activeToken && codexAccountIdentity(activeToken);
    const staged = codexAccountIdentity(accessToken);
    if (!active || !staged || active.accountId !== staged.accountId) return false;
    if (active.memberId && staged.memberId) return active.memberId === staged.memberId;
    if (active.userId && staged.userId) return active.userId === staged.userId;
    return Boolean(active.subject && active.subject === staged.subject);
  }

  /** Promote an already verified, plan-scoped OAuth credential into the canonical runtime owner. */
  public promoteCredential(sourceAccount: string, sameAccountOnly = false): OpenAICodexOAuthStatus {
    this.assertKeychainAvailable();
    if (sourceAccount === OPENAI_CODEX_OAUTH_ACCOUNT) {
      throw new ConflictError({ message: "OAuth promotion requires a temporary credential owner." });
    }
    const { credential, problem } = this.readCredential(sourceAccount);
    if (!credential || problem) {
      throw new Error("The temporary OpenAI Codex OAuth credential is unavailable or requires reauthorization.");
    }
    if (sameAccountOnly && !this.isSameAccount(credential.accessToken)) {
      throw new ConflictError({ message: "The active ChatGPT account changed during reconnect. Start login again." });
    }
    // Write canonical state before removing staging custody. Reconciliation can
    // safely clean the duplicate if the process stops between these operations.
    this.saveCredential(credential, OPENAI_CODEX_OAUTH_ACCOUNT);
    this.removeCredential(sourceAccount);
    return this.getStatus();
  }

  public discardCredential(credentialAccount: string): void {
    if (credentialAccount === OPENAI_CODEX_OAUTH_ACCOUNT) {
      throw new ConflictError({ message: "Temporary OAuth cleanup cannot target the canonical credential owner." });
    }
    this.assertKeychainAvailable();
    this.removeCredential(credentialAccount);
  }

  public close(): void {
    this.pendingFlows.clear();
    this.callbackServer?.close();
    this.callbackServer = null;
    this.callbackServerStart = null;
  }

  public async resolveAccessToken(credentialAccount = OPENAI_CODEX_OAUTH_ACCOUNT): Promise<string> {
    const credential = requireSignIn(await this.readForUse(credentialAccount));
    if (!credential.expiresAt || credential.expiresAt > Date.now() + OPENAI_CODEX_REFRESH_SKEW_MS) {
      return credential.accessToken;
    }
    return this.refreshAndPersist(credential, credentialAccount);
  }

  /**
   * Refresh after the provider rejected `rejectedAccessToken` as expired, even
   * when the stored expiry still looks valid (the session can be revoked
   * upstream). When another caller already rotated the token, the stored
   * token is returned without a second refresh-token exchange.
   */
  public async forceRefreshAccessToken(
    rejectedAccessToken: string,
    credentialAccount = OPENAI_CODEX_OAUTH_ACCOUNT,
  ): Promise<string> {
    const credential = requireSignIn(await this.readForUse(credentialAccount));
    if (credential.accessToken !== rejectedAccessToken) {
      return credential.accessToken;
    }
    return this.refreshAndPersist(credential, credentialAccount);
  }

  /** Single-flight per account: concurrent callers share one refresh-token exchange. */
  private refreshAndPersist(credential: OpenAICodexOAuthCredential, credentialAccount: string): Promise<string> {
    const inflight = this.inflightRefreshes.get(credentialAccount);
    if (inflight) {
      return inflight;
    }
    const pending = this.runRefresh(credential, credentialAccount).finally(() => {
      this.inflightRefreshes.delete(credentialAccount);
    });
    this.inflightRefreshes.set(credentialAccount, pending);
    return pending;
  }

  /**
   * A disconnect or fresh login can replace the credential while the exchange
   * is in flight. Each write re-checks the stored credential synchronously (no
   * await between read and write), so a stale result never overwrites newer
   * state: the newer credential wins and the stale outcome is discarded.
   */
  private async runRefresh(credential: OpenAICodexOAuthCredential, credentialAccount: string): Promise<string> {
    let refreshed: OpenAICodexOAuthCredential;
    try {
      refreshed = await this.refreshCredential(credential);
    } catch (error) {
      if (!isReauthRefreshError(error)) {
        // Transient failure (network, timeout, 5xx, 429): the refresh token may
        // still be valid, so leave the stored credential untouched.
        throw new Error(
          `OpenAI Codex OAuth token refresh failed (${describeTransientRefreshFailure(error)}). Try again shortly.`,
          {
            cause: error,
          },
        );
      }
      if (this.isStillStoredCredential(credential, credentialAccount)) {
        this.saveCredential(
          {
            ...credential,
            requiresReauth: true,
            updatedAt: Date.now(),
          },
          credentialAccount,
        );
      }
      throw new Error(`OpenAI Codex OAuth token refresh failed. ${codexSignInProblem("unusable").message}`, {
        cause: error,
      });
    }
    if (!this.isStillStoredCredential(credential, credentialAccount)) {
      return requireSignIn(this.readCredential(credentialAccount)).accessToken;
    }
    this.saveCredential(refreshed, credentialAccount);
    return refreshed.accessToken;
  }

  private isStillStoredCredential(credential: OpenAICodexOAuthCredential, credentialAccount: string): boolean {
    const { credential: current } = this.readCredential(credentialAccount);
    return (
      current?.accessToken === credential.accessToken &&
      current.refreshToken === credential.refreshToken &&
      !current.requiresReauth
    );
  }

  private isKeychainAvailable(): boolean {
    return this.secretStore.isAvailable();
  }

  private assertKeychainAvailable(): void {
    if (!this.isKeychainAvailable()) {
      throw new SecretStoreUnavailableError("OS keychain backend is required for OpenAI Codex OAuth.");
    }
  }

  /**
   * Reads without blocking the Gateway, and asks twice when the first answer is doubtful. A read that overlapped a
   * sign-in, renewal or disconnect starts over: its token may already be spent.
   */
  private async readForUse(account: string): Promise<SignInReading> {
    if (!this.isKeychainAvailable()) return this.remember(account, { problem: "no_keychain" });
    let doubt: KeychainAnswer | undefined;
    for (let tries = 0; tries < 2; ) {
      const revision = this.credentialRevision;
      let answer: KeychainAnswer;
      try {
        answer = parseCredential(await this.secretStore.getSecretAsync(account));
      } catch {
        answer = "failed";
      }
      if (revision !== this.credentialRevision) continue;
      const reading = judgeAnswer(answer, doubt, this.expectsRecord(account));
      if (reading) return this.remember(account, reading);
      doubt = answer;
      tries++;
    }
    return this.remember(account, { problem: "unreadable" });
  }

  /** Asks only once, because the Gateway waits for it: a doubtful answer is confirmed by the next question. */
  private readForStatus(account: string): SignInReading {
    if (!this.isKeychainAvailable()) return this.remember(account, { problem: "no_keychain" });
    const answer = this.readNow(account);
    const doubt = account === OPENAI_CODEX_OAUTH_ACCOUNT ? this.lastStatus?.doubt : undefined;
    const reading = judgeAnswer(answer, doubt, this.expectsRecord(account));
    return reading ? this.remember(account, reading) : this.remember(account, { problem: "unreadable" }, answer);
  }

  /** Whether the last read leaves reason to believe that a sign-in is stored, so that "nothing" needs proof. */
  private expectsRecord(account: string): boolean {
    const last = account === OPENAI_CODEX_OAUTH_ACCOUNT ? this.lastStatus?.status : undefined;
    return Boolean(last?.connected || last?.problem);
  }

  /** Blocks the Gateway while it waits for the keychain. */
  private readNow(credentialAccount: string): KeychainAnswer {
    try {
      return parseCredential(this.secretStore.getSecret(credentialAccount));
    } catch {
      return "failed";
    }
  }

  /**
   * For the steps that must compare and write with nothing in between. It asks twice, because one doubtful answer
   * there would throw away a token that was just renewed.
   */
  private readCredential(credentialAccount: string): SignInReading {
    const first = this.readNow(credentialAccount);
    return (
      judgeAnswer(first, undefined, true) ??
      judgeAnswer(this.readNow(credentialAccount), first, true) ?? { problem: "unreadable" }
    );
  }

  private saveCredential(credential: OpenAICodexOAuthCredential, credentialAccount = OPENAI_CODEX_OAUTH_ACCOUNT): void {
    this.secretStore.setSecret(credentialAccount, JSON.stringify(credential));
    this.credentialRevision++;
    this.remember(credentialAccount, readingOf(credential));
  }

  private removeCredential(credentialAccount: string): void {
    this.secretStore.deleteSecret(credentialAccount);
    this.credentialRevision++;
    this.remember(credentialAccount, {});
  }

  private projectPendingFlow(flowId: string, flow: PendingDeviceFlow): OpenAICodexDeviceStartResponse {
    return {
      flowId,
      providerId: OPENAI_CODEX_PROVIDER_ID,
      verificationUrl: flow.verificationUrl,
      expiresAt: new Date(flow.expiresAt).toISOString(),
      pollAfterMs: flow.intervalMs,
    };
  }

  private async ensureCallbackServer(): Promise<void> {
    if (this.callbackServer?.listening) {
      return;
    }
    if (this.callbackServerStart) {
      return this.callbackServerStart;
    }

    const server = createServer((request, response) => this.handleOAuthCallback(request, response));
    this.callbackServer = server;
    this.callbackServerStart = new Promise((resolve, reject) => {
      const handleError = (error: Error & { code?: unknown }) => {
        server.off("listening", handleListening);
        this.callbackServer = null;
        this.callbackServerStart = null;
        const code = typeof error.code === "string" ? ` (${error.code})` : "";
        reject(
          new Error(
            `OpenAI Codex OAuth could not start the local callback server at http://${this.callbackConfig.host}:${this.callbackConfig.port}${this.callbackConfig.path}${code}. Close anything using that port and start ChatGPT login again.`,
          ),
        );
      };
      const handleListening = () => {
        server.off("error", handleError);
        resolve();
      };
      server.once("error", handleError);
      server.once("listening", handleListening);
      server.listen(this.callbackConfig.port, this.callbackConfig.host);
    });

    return this.callbackServerStart;
  }

  private handleOAuthCallback(request: IncomingMessage, response: ServerResponse): void {
    try {
      const url = new URL(request.url ?? "", "http://localhost");
      if (url.pathname !== this.callbackConfig.path) {
        writeOAuthHtml(response, 404, "OpenAI Codex login", "Callback route not found.");
        return;
      }

      const state = trimNonEmptyString(url.searchParams.get("state"));
      this.purgeExpiredPendingFlows();
      const flowEntry = state ? this.findPendingFlowByState(state) : undefined;
      if (!flowEntry) {
        writeOAuthHtml(response, 400, "OpenAI Codex login", "This login request is no longer active.");
        return;
      }

      const { flowId, flow } = flowEntry;
      if (Date.now() >= flow.expiresAt) {
        this.pendingFlows.delete(flowId);
        writeOAuthHtml(response, 400, "OpenAI Codex login", "This login request expired. Start ChatGPT login again.");
        return;
      }

      const authorizationError = trimNonEmptyString(url.searchParams.get("error"));
      if (authorizationError) {
        const description = trimNonEmptyString(url.searchParams.get("error_description"));
        flow.error = description ? `${authorizationError}: ${description}` : authorizationError;
        writeOAuthHtml(response, 400, "OpenAI Codex login", "OpenAI rejected the login request.");
        return;
      }

      const authorizationCode = trimNonEmptyString(url.searchParams.get("code"));
      if (!authorizationCode) {
        flow.error = "OpenAI callback did not include an authorization code.";
        writeOAuthHtml(response, 400, "OpenAI Codex login", "OpenAI did not return an authorization code.");
        return;
      }

      flow.authorizationCode = authorizationCode;
      writeOAuthHtml(
        response,
        200,
        "OpenAI Codex login complete",
        "OpenAI authentication completed. You can close this window and return to GoatCitadel.",
      );
    } catch {
      writeOAuthHtml(response, 500, "OpenAI Codex login", "Internal error while processing OAuth callback.");
    }
  }

  private findPendingFlowByState(state: string): { flowId: string; flow: PendingDeviceFlow } | undefined {
    for (const [flowId, flow] of this.pendingFlows) {
      if (flow.state === state) {
        return { flowId, flow };
      }
    }
    return undefined;
  }

  private purgeExpiredPendingFlows(now = Date.now()): void {
    for (const [flowId, flow] of this.pendingFlows.entries()) {
      if (now >= flow.expiresAt) {
        this.pendingFlows.delete(flowId);
      }
    }
  }

  private buildAuthorizationUrl(params: { state: string; codeChallenge: string }): string {
    const url = new URL(OPENAI_CODEX_AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", OPENAI_CODEX_CLIENT_ID);
    url.searchParams.set("redirect_uri", this.callbackConfig.redirectUri);
    url.searchParams.set("scope", OPENAI_CODEX_SCOPE);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", params.state);
    url.searchParams.set("id_token_add_organizations", "true");
    url.searchParams.set("codex_cli_simplified_flow", "true");
    url.searchParams.set("originator", "pi");
    return url.toString();
  }

  private async exchangeAuthorizationCode(
    authorizationCode: string,
    codeVerifier: string,
  ): Promise<OpenAICodexOAuthCredential> {
    const body = await this.postOAuthToken(
      new URLSearchParams({
        grant_type: "authorization_code",
        code: authorizationCode,
        redirect_uri: this.callbackConfig.redirectUri,
        client_id: OPENAI_CODEX_CLIENT_ID,
        code_verifier: codeVerifier,
      }),
      "OpenAI Codex OAuth token exchange failed",
    );
    const accessToken = trimNonEmptyString(body.access_token);
    const refreshToken = trimNonEmptyString(body.refresh_token);
    if (!accessToken || !refreshToken) {
      throw new Error("OpenAI Codex token exchange succeeded but did not return OAuth tokens.");
    }
    return buildCredentialFromTokens({ accessToken, refreshToken, expiresIn: body.expires_in });
  }

  private async refreshCredential(credential: OpenAICodexOAuthCredential): Promise<OpenAICodexOAuthCredential> {
    const body = await this.postOAuthToken(
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        client_id: OPENAI_CODEX_CLIENT_ID,
      }),
      "OpenAI Codex token refresh failed",
    );
    const accessToken = trimNonEmptyString(body.access_token);
    if (!accessToken) {
      throw new InvalidRefreshResponseError("OpenAI Codex token refresh did not return an access token.");
    }
    return buildCredentialFromTokens({
      accessToken,
      refreshToken: trimNonEmptyString(body.refresh_token) ?? credential.refreshToken,
      expiresIn: body.expires_in,
    });
  }

  private async postOAuthToken(params: URLSearchParams, prefix: string): Promise<OAuthTokenPayload> {
    const response = await this.fetchFn(OPENAI_CODEX_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params,
      redirect: "manual",
      // Bounds the whole exchange, including a stall before response headers.
      signal: AbortSignal.timeout(OPENAI_CODEX_TOKEN_REQUEST_TIMEOUT_MS),
    });
    const bodyText = await readBoundedResponseText(response, {
      maxBytes: 64 * 1024,
      timeoutMs: 5_000,
      label: "OpenAI Codex OAuth",
    });
    if (!response.ok) {
      throw new OAuthTokenEndpointError(
        formatOpenAIAuthError(prefix, response, bodyText),
        response.status,
        trimNonEmptyString(parseJsonObject(bodyText)?.error),
      );
    }
    const body = parseJsonObject(bodyText);
    return (body ?? {}) as OAuthTokenPayload;
  }
}

const REAUTH_OAUTH_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

class OAuthTokenEndpointError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly oauthError?: string,
  ) {
    super(message);
    this.name = "OAuthTokenEndpointError";
  }
}

class InvalidRefreshResponseError extends Error {}

function isReauthRefreshError(error: unknown): boolean {
  return (
    error instanceof OAuthTokenEndpointError &&
    error.oauthError !== undefined &&
    REAUTH_OAUTH_ERRORS.has(error.oauthError)
  );
}

function describeTransientRefreshFailure(error: unknown): string {
  if (error instanceof OAuthTokenEndpointError) {
    return `HTTP ${error.status}`;
  }
  if (error instanceof InvalidRefreshResponseError) {
    return "invalid response";
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "timeout";
  }
  return "network error";
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function base64Url(value: Buffer): string {
  return value.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function buildCredentialFromTokens(params: {
  accessToken: string;
  refreshToken: string;
  expiresIn?: unknown;
}): OpenAICodexOAuthCredential {
  const expiresInMs = normalizeTokenLifetimeMs(params.expiresIn);
  const expiresAt =
    expiresInMs !== undefined ? Date.now() + expiresInMs : resolveCodexAccessTokenExpiry(params.accessToken);
  const identity = resolveCodexAuthIdentity(params.accessToken);
  return {
    accessToken: params.accessToken,
    refreshToken: params.refreshToken,
    expiresAt,
    accountLabel: identity.accountLabel,
    updatedAt: Date.now(),
  };
}

function normalizeTokenLifetimeMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value * 1000);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10) * 1000;
  }
  return undefined;
}

function resolveNextPollDelayMs(intervalMs: number, deadlineMs: number): number {
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  return Math.min(Math.max(intervalMs, OPENAI_CODEX_OAUTH_MIN_INTERVAL_MS), remainingMs);
}

function parseCredential(raw: string | undefined): KeychainAnswer {
  if (raw === undefined) return "nothing";
  const parsed = parseJsonObject(raw);
  return isOpenAICodexOAuthCredential(parsed) ? parsed : "damaged";
}

function readingOf(credential: OpenAICodexOAuthCredential): SignInReading {
  return credential.requiresReauth ? { credential, problem: "unusable" } : { credential };
}

/**
 * What an answer proves, given the doubtful one before it. A Windows profile that is in use can briefly answer with an
 * error, nothing or half a record, so only the same answer twice in a row counts, or "nothing" at once where no record
 * is expected. Undefined asks for one more read.
 */
function judgeAnswer(
  answer: KeychainAnswer,
  doubt: KeychainAnswer | undefined,
  recordExpected: boolean,
): SignInReading | undefined {
  if (typeof answer === "object") return readingOf(answer);
  if (answer === "nothing" && (doubt ? doubt === "nothing" : !recordExpected)) return {};
  return answer === "damaged" && doubt === "damaged" ? { problem: "unusable" } : undefined;
}

/** The sign-in for a model request, or the reason why there is none to use. */
function requireSignIn({ credential, problem }: SignInReading): OpenAICodexOAuthCredential {
  if (credential && !problem) return credential;
  if (!problem) throw new Error("OpenAI Codex OAuth is not connected. Connect ChatGPT OAuth in Settings first.");
  const { message } = codexSignInProblem(problem);
  throw problem === "unusable" ? new Error(message) : new SecretStoreUnavailableError(message);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function trimNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sanitizeOAuthErrorText(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 400);
}

function formatOpenAIAuthError(prefix: string, response: Response, bodyText: string): string {
  const body = parseJsonObject(bodyText);
  const error = trimNonEmptyString(body?.error);
  const description = trimNonEmptyString(body?.error_description);
  if (error && description) {
    return `${prefix}: ${sanitizeOAuthErrorText(error)} (${sanitizeOAuthErrorText(description)})`;
  }
  if (error) {
    return `${prefix}: ${sanitizeOAuthErrorText(error)}`;
  }
  const snippet = sanitizeOAuthErrorText(bodyText);
  return snippet ? `${prefix}: HTTP ${response.status} ${snippet}` : `${prefix}: HTTP ${response.status}`;
}

function isOpenAICodexOAuthCredential(value: unknown): value is OpenAICodexOAuthCredential {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as OpenAICodexOAuthCredential;
  return [candidate.accessToken, candidate.refreshToken].every((token) => typeof token === "string" && token !== "");
}

function resolveCodexAccessTokenExpiry(accessToken: string): number | undefined {
  const payload = decodeCodexJwtPayload(accessToken);
  const exp = normalizeFutureEpochSeconds(payload?.exp);
  return exp ? exp * 1000 : undefined;
}

function codexAccountIdentity(accessToken: string) {
  // These access tokens come from the provider's own exchange. Compare stable
  // account and principal claims, never the editable display label.
  const payload = decodeCodexJwtPayload(accessToken);
  const auth = payload?.[OPENAI_CODEX_AUTH_CLAIM];
  if (!auth || typeof auth !== "object") return undefined;
  const claims = auth as Record<string, unknown>;
  const accountId = trimNonEmptyString(claims.chatgpt_account_id);
  return accountId
    ? {
        accountId,
        memberId: trimNonEmptyString(claims.chatgpt_account_user_id),
        userId: trimNonEmptyString(claims.chatgpt_user_id) ?? trimNonEmptyString(claims.user_id),
        subject: trimNonEmptyString(payload?.sub),
      }
    : undefined;
}

function resolveCodexAuthIdentity(accessToken: string): { accountLabel?: string } {
  const payload = decodeCodexJwtPayload(accessToken);
  const profile = payload?.[OPENAI_CODEX_PROFILE_CLAIM];
  const email =
    profile && typeof profile === "object" ? trimNonEmptyString((profile as { email?: unknown }).email) : undefined;
  if (email) {
    return { accountLabel: email };
  }

  const auth = payload?.[OPENAI_CODEX_AUTH_CLAIM];
  const chatGptAccountId =
    auth && typeof auth === "object"
      ? trimNonEmptyString((auth as { chatgpt_account_id?: unknown }).chatgpt_account_id)
      : undefined;
  if (chatGptAccountId) {
    return { accountLabel: `chatgpt-${shortHash(chatGptAccountId)}` };
  }

  const sub = trimNonEmptyString(payload?.sub);
  return sub ? { accountLabel: `id-${shortHash(sub)}` } : {};
}

function decodeCodexJwtPayload(accessToken: string): Record<string, unknown> | null {
  const parts = accessToken.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const decoded = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
    return parseJsonObject(decoded);
  } catch {
    return null;
  }
}

function normalizeFutureEpochSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return undefined;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 12);
}

function writeOAuthHtml(response: ServerResponse, statusCode: number, title: string, body: string): void {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #071016; color: #e7f6f2; }
      main { max-width: 520px; padding: 32px; border: 1px solid #1f3d45; background: #0b1720; border-radius: 12px; }
      h1 { margin: 0 0 12px; font-size: 22px; }
      p { margin: 0; color: #b7cbc8; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(body)}</p>
    </main>
  </body>
</html>`);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
