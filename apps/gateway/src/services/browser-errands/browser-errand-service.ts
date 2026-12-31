import { randomUUID } from "node:crypto";
import { aborted } from "node:util";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ConnectorDeliveryWorkflowPayload,
  ToolInvokeRequest,
} from "@goatcitadel/contracts";
import {
  BROWSER_ERRAND_GOAL_MAX_CHARS,
  browserErrandScopeOf,
  ErrandBrowserLaunchError,
  type BrowserErrandScope,
  type ErrandBrowserSession,
  type ErrandOverlayEvent,
} from "@goatcitadel/policy-engine";
import {
  createErrandApprovalGate,
  errandLoopApprovalHooks,
  ERRAND_STOPPED_ACTOR_ID,
  ERRAND_WINDOW_ACTOR_ID,
  type ErrandApprovalGate,
  type ErrandApprovalGateDeps,
} from "./errand-approval-gate.js";
import type { BrowserResearch } from "@goatcitadel/contracts";
import type { researchCheckpoints, ResearchKey } from "./errand-checkpoint.js";
import { launchWithRetry } from "./errand-launch.js";
import { createPageVerifier } from "./errand-notebook.js";
import {
  runErrandLoop,
  type ErrandLoopDeps,
  type ErrandOutcome,
  type ErrandProgress,
  type InterruptedBrowserAction,
} from "./errand-loop.js";
import type { ErrandWebSearch } from "./errand-web-search.js";
import { resolveOwnedErrandOrigin, type ErrandOrigin, type ErrandOriginDeps } from "./errand-origin.js";
import { confirmDelivery, type ErrandTrackedDelivery } from "./errand-approval-delivery.js";
import { warnErrandButtonClearFailure } from "./errand-approval-buttons.js";
import type { ErrandChannelReplies, PendingErrandDelivery } from "./errand-channel-replies.js";
import { warnErrandNoticeFailure } from "./errand-channel-notices.js";
import { ERRAND_APPROVAL_KIND } from "./errand-constants.js";
import { createRemoteHandOver, startRemotePointer } from "./browser-errand-remote.js";
import type { RemoteInputAudit } from "./errand-remote-pointer.js";

export const BROWSER_ERRAND_DISABLED_MESSAGE = "Browser errands are turned off. Turn on Browser errands in Settings.";
export const BROWSER_ERRAND_REMOTE_HARDENED_MESSAGE =
  "Browser errands aren't available on this GoatCitadel. They need GoatCitadel running on your own PC.";
/** A channel sender who is not the operator's own account (see `isErrandOwner`) asked for an errand. */
export const BROWSER_ERRAND_OWNER_ONLY_MESSAGE = "Only the owner can start a browser errand here.";
/** Someone other than the operator's own account answered an errand approval in a channel. */
export const BROWSER_ERRAND_OWNER_ANSWER_MESSAGE = "Only the owner can answer this.";
export const BROWSER_ERRAND_BUSY_MESSAGE = "Another errand is running. Stop it or wait for it to finish.";
export const BROWSER_ERRAND_NO_TURN_MESSAGE = "Browser errands run only inside a Chat turn.";
export const BROWSER_ERRAND_NO_GOAL_MESSAGE = "Say what the errand is.";
export const BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE =
  "The errand browser is already open in another GoatCitadel or didn't close cleanly. Close Chrome windows using the GoatCitadel profile and try again.";
export const BROWSER_ERRAND_CHROME_MISSING_MESSAGE =
  "GoatCitadel couldn't find Google Chrome on this PC. Install Chrome and try again.";
export const BROWSER_ERRAND_LAUNCH_FAILED_MESSAGE = "The errand browser didn't start. Try again.";
export const BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE = "GoatCitadel is shutting down, so the errand can't start.";
export const BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE =
  "GoatCitadel couldn't verify network protection for this browser session. Browser Errands stopped before taking control.";
/** How long Gateway shutdown waits for a running errand to withdraw its approval and settle before closing Chrome. */
export const ERRAND_DISPOSE_SETTLE_MS = 5_000;
export const BROWSER_ERRAND_WINDOW_CLOSED_SUMMARY = "The errand window was closed.";
export const BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY = "GoatCitadel couldn't record the approval, so it stopped.";
export const BROWSER_ERRAND_APPROVAL_WITHDRAWAL_UNCONFIRMED_SUMMARY =
  "The errand stopped. GoatCitadel couldn't confirm that its pending approval was withdrawn.";

export const ERRAND_BANNER_TEXT = "GoatCitadel is using this browser";
export const ERRAND_SIGN_IN_BANNER_TEXT = "Sign in, then press Hand back";
export const ERRAND_TAKEN_OVER_BANNER_TEXT = "You're in control. Press Hand back when you're done";
/** A step thumbnail is uploaded at most this often, so Chat shows progress without storing every screenshot. */
export const ERRAND_THUMBNAIL_EVERY_STEPS = 3;
export const ERRAND_PLANNED_BEFORE_TAKEOVER_MESSAGE =
  "The operator took over after that screenshot, so nothing was run. Look at the screen again.";
/** The window stays on the final page this long after an errand, then closes. */
export const ERRAND_IDLE_CLOSE_MS = 15 * 60_000;
const STATUS_HISTORY_LIMIT = 20;
const VIEWPORT_CENTER = { x: 640, y: 400 } as const;

export type ErrandViewState = "running" | "waiting_on_you" | "taken_over" | "finished";

export interface ErrandStatusView {
  research?: BrowserResearch;
  errandId: string;
  toolRunId: string;
  state: ErrandViewState;
  stepCount: number;
  stepText: string;
  thumbnailAttachmentId?: string;
  finalAttachmentId?: string;
  modelRequests: number;
  outcome?: ErrandOutcome["status"];
  summary?: string;
  /** While the errand waits on a step approval: that approval, so Chat can show it as soon as it exists. */
  pendingApprovalId?: string;
  /** While the errand waits for the operator to clear a sign-in or bot check in the browser window and hand it back. */
  handOverReason?: "sign_in" | "bot_check";
}

export interface BrowserErrandToolResult extends Record<string, unknown> {
  research?: BrowserResearch;
  outcome: ErrandOutcome["status"];
  answer?: string;
  summary: string;
  steps: number;
  modelRequests: number;
  visitedUrls: string[];
  finalScreenshotAttachmentId?: string;
}

type GateDeps = Pick<ErrandApprovalGateDeps, "approvals" | "storage" | "attachments" | "realtime" | "escalate">;

export interface BrowserErrandServiceDeps {
  readAvailability(): Promise<"available" | "disabled" | "remote_hardened">;
  /** Reads where a turn came from and who sent it, for the owner rule, and which model it answers with. */
  origin: ErrandOriginDeps;
  launchBrowser(signal: AbortSignal): Promise<ErrandBrowserSession>;
  hasGatewayEgress(browser: ErrandBrowserSession): boolean;
  callModel(
    request: ChatCompletionRequest,
    lineage: { errandId: string; sessionId: string; turnId: string; workspaceId?: string },
  ): Promise<ChatCompletionResponse>;
  gate: GateDeps;
  /** The Gateway's governed web search for the errand's research; without it, errands search in their browser. */
  searchWeb?: ErrandWebSearch;
  now?(): number;
  /** Tests inject a fake loop or gate; production uses the real ones. */
  runLoop?(deps: ErrandLoopDeps, input: { goal: string; scope: BrowserErrandScope }): Promise<ErrandOutcome>;
  createGate?: (deps: ErrandApprovalGateDeps) => ErrandApprovalGate;
  idleCloseMs?: number;
  disposeSettleMs?: number;
  /** Builds the answers to APPROVE / DENY / STOP replies in channel conversations, from this service. */
  channelReplies?(service: BrowserErrandService): ErrandChannelReplies;
}

interface ActiveErrand {
  view: ErrandStatusView;
  /** Where the errand was started: Chat on the PC, or the operator's channel conversation. */
  origin: ErrandOrigin;
  controller: AbortController;
  gate?: ErrandApprovalGate;
  handBackWaiters: Set<(answer: "resumed" | "stopped") => void>;
  takenOverSince?: number;
  takenOverMs: number;
  /** The errand's clock, read once from the service's dependencies. */
  now: () => number;
  /** Counts the operator's Take overs; a batch planned from a screenshot taken before the latest one never runs. */
  takeovers: number;
  /** `takeovers` when the latest screenshot for the model was taken. */
  takeoversAtCapture: number;
  windowClosed: boolean;
  /** The gate could not record (or withdraw) an approval, so the errand was stopped without one. */
  approvalUnrecorded: boolean;
  awaitingApproval: boolean;
  /** Set the moment Stop starts, before its withdrawal is awaited: from then on no approval or action goes ahead. */
  stopping: boolean;
  finishing?: boolean;
  dispatching?: boolean;
  approvalWithdrawal?: Promise<boolean>;
  /** Resolves once the run has finished its cleanup, whatever its outcome. */
  settled?: Promise<void>;
  /**
   * This errand's approvals queued to channel conversations, oldest first. A text reply there can answer one only once
   * its provider send has completed (`deliveredAt`, read from the delivery and kept once known).
   */
  deliveries: ReadonlyArray<ErrandTrackedDelivery & { deliveredAt?: number }>;
  /** The deliveries whose buttons were already sent for removal, by delivery run id. */
  buttonsCleared: Set<string>;
}

/** Approval evidence could not be recorded: the errand stops (fail closed) and its summary says why. */
function stopApprovalUnrecorded(errand: ActiveErrand, error: unknown): void {
  // eslint-disable-next-line no-console -- bounded diagnostic; the errand stops and says why.
  console.warn("[goatcitadel] browser errand approval could not be recorded", {
    errandId: errand.view.errandId,
    error: error instanceof Error ? error.message : String(error),
  });
  errand.approvalUnrecorded = true;
  errand.controller.abort();
}

/** Runs one browser errand at a time in GoatCitadel's own Chrome window, for the `browser.errand` tool. */
export class BrowserErrandService {
  private active: ActiveErrand | undefined;
  private browser: ErrandBrowserSession | undefined;
  private idleClose: Promise<void> | undefined;
  private interruptedBrowser: ErrandBrowserSession | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly views = new Map<string, ErrandStatusView>();
  private readonly gateDependencies: GateDeps;
  private readonly disposeSettleMs: number;
  private disposed = false;

  /** Answers whole-message APPROVE / DENY / STOP replies in the conversations this errand asked in. */
  public readonly channelReplies: ErrandChannelReplies | undefined;

  /** While the running errand is paused on a bot check: its page, the operator's relayed pointer, and Hand back. */
  public readonly remote = createRemoteHandOver(
    () => ({ errand: this.active, browser: this.browser }),
    // The same path as Hand back in the errand's window.
    (errand, browser) => this.onOverlayEvent(errand, browser, { type: "hand_back" }, errand.now),
    (entry) => this.remoteAudit?.(entry) ?? Promise.resolve(),
  );

  public constructor(
    private readonly deps: BrowserErrandServiceDeps,
    private readonly checkpoints?: ReturnType<typeof researchCheckpoints>,
    /** Records each accepted press, tap and hand back from another device in the audit log. */
    private readonly remoteAudit?: RemoteInputAudit,
  ) {
    this.gateDependencies = deps.gate;
    this.disposeSettleMs = deps.disposeSettleMs ?? ERRAND_DISPOSE_SETTLE_MS;
    this.channelReplies = deps.channelReplies?.(this);
  }

  /** Where the running errand was started, if one is running. */
  public getActiveOrigin(): ErrandOrigin | undefined {
    const origin = this.active?.origin;
    return origin ? { ...origin } : undefined;
  }

  /**
   * Remembers that the running errand's approval was queued to a channel conversation. It targets the single active
   * errand (only one runs at a time); a record that arrives after that errand ended is dropped. Queueing is not
   * delivery: the record counts for a reply only once `sentAt` reports the completed provider send.
   */
  public recordDelivery(record: ErrandTrackedDelivery): void {
    const errand = this.active;
    if (!errand) {
      return;
    }
    const { approvalId, connectionId, target, deliveryRunId, sentAt, buttons, providerMessageId } = record;
    errand.deliveries = [
      ...errand.deliveries,
      {
        approvalId,
        connectionId,
        target,
        deliveryRunId,
        sentAt,
        ...(buttons !== undefined ? { buttons } : {}),
        ...(providerMessageId ? { providerMessageId } : {}),
      },
    ];
  }

  /** A committed send can finish after its approval or errand ended; no errand state is retained for that wait. */
  public async onConnectorDeliveryCompleted(
    deliveryRunId: string,
    payload: ConnectorDeliveryWorkflowPayload,
    checkpointState: Record<string, unknown>,
  ): Promise<void> {
    const action = payload.payload;
    const approvalId = payload.correlationId?.trim();
    const target = typeof action?.target === "string" ? action.target.trim() : "";
    const template = action?.interactiveActionTemplate;
    const result = checkpointState.result as Record<string, unknown> | undefined;
    const messageId = typeof result?.providerMessageId === "string" ? result.providerMessageId.trim() : "";
    if (
      this.disposed ||
      !this.channelReplies?.clearButtons ||
      payload.connectorType !== "integration_connection" ||
      payload.action !== "channel.send" ||
      !payload.connectorId.startsWith("integration:") ||
      !approvalId ||
      !target ||
      !messageId ||
      typeof template !== "object" ||
      template === null ||
      !Array.isArray((template as Record<string, unknown>).buttons) ||
      ((template as Record<string, unknown>).buttons as unknown[]).length === 0
    ) {
      return;
    }
    // Keep this reference across the read so a concurrent answer's normal cleanup shares its claim set.
    const errand = this.active;
    try {
      const approval = await this.gateDependencies.storage.approvals.get(approvalId);
      if (approval.kind !== ERRAND_APPROVAL_KIND) return;
      const active = this.active;
      if (
        approval.status === "pending" &&
        active?.gate?.pendingApprovalId() === approvalId &&
        !active.stopping &&
        !active.controller.signal.aborted
      )
        return;
      const owner = errand?.deliveries.some((item) => item.deliveryRunId === deliveryRunId) ? errand : undefined;
      await this.clearDeliveredButtons(owner, [
        {
          approvalId,
          connectionId: payload.connectorId.slice("integration:".length),
          target,
          deliveryRunId,
          buttons: true,
          sentAt: async () => undefined,
          providerMessageId: async () => messageId,
        },
      ]);
    } catch (error) {
      warnErrandButtonClearFailure(error);
    }
  }

  /**
   * The approval the running errand is waiting on right now, when its send to this conversation completed no later than
   * `sentAt` (when the answering message arrived) and its stored record is still pending. An older or stale delivery
   * to the same conversation never counts, so a reply can only answer the question that was already in front of it.
   */
  public async pendingDeliveryFor(
    connectionId: string,
    target: string,
    sentAt: number = Number.POSITIVE_INFINITY,
  ): Promise<PendingErrandDelivery | undefined> {
    const errand = this.active;
    const gate = errand?.gate;
    const approvalId = gate?.pendingApprovalId();
    if (!errand || !gate || !approvalId || errand.stopping || errand.controller.signal.aborted) {
      return undefined;
    }
    let delivered = false;
    for (const item of errand.deliveries) {
      if (item.approvalId !== approvalId || item.connectionId !== connectionId || item.target !== target) {
        continue;
      }
      const deliveredAt = item.deliveredAt ?? (await confirmDelivery(errand, item));
      if (deliveredAt !== undefined && deliveredAt <= sentAt) {
        delivered = true;
        break;
      }
    }
    if (!delivered || !(await gate.isPending(approvalId))) {
      return undefined;
    }
    if (
      this.active !== errand ||
      errand.stopping ||
      errand.controller.signal.aborted ||
      gate.pendingApprovalId() !== approvalId
    ) {
      return undefined;
    }
    return { approvalId, errandId: errand.view.errandId };
  }

  public getStatus(toolRunId: string): ErrandStatusView | undefined {
    const view = this.views.get(toolRunId);
    if (!view) return undefined;
    const active = this.active;
    const pendingApprovalId =
      view.state === "waiting_on_you" && active?.view.toolRunId === toolRunId
        ? active.gate?.pendingApprovalId()
        : undefined;
    const { handOverReason, ...rest } = view;
    // Only a live hand-over pause says why; an approval wait never does.
    const pausedFor = view.state === "waiting_on_you" && !pendingApprovalId ? handOverReason : undefined;
    return {
      ...rest,
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
      ...(pausedFor ? { handOverReason: pausedFor } : {}),
    };
  }

  public async continuation(key: ResearchKey, expectedContent?: string) {
    await this.assertAllowed();
    if (this.active || this.disposed) return;
    return this.checkpoints?.continuation(key, expectedContent);
  }

  public finish(errandId: string): boolean {
    const active = this.active;
    if (
      !active ||
      active.view.errandId !== errandId ||
      active.stopping ||
      active.dispatching ||
      active.view.state !== "running" ||
      active.gate?.pendingApprovalId() ||
      !active.view.research
    )
      return false;
    active.finishing = true;
    active.view.research.finishing = true;
    return true;
  }

  public async stop(errandId: string, actorId: string): Promise<boolean> {
    const errand = this.active;
    if (!errand || errand.view.errandId !== errandId) {
      return false;
    }
    // Fence first, synchronously: an approval decided while the withdrawal below is in flight must not be acted on.
    errand.stopping = true;
    // Withdraw under the stopping actor before the abort lets the gate withdraw it as a system stop.
    await this.withdrawApproval(errand, actorId);
    errand.controller.abort();
    this.resolveHandBack(errand, "stopped");
    return true;
  }

  /** Gateway shutdown: refuses new errands, stops the running one (withdrawing its approval), then closes Chrome. */
  public async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const errand = this.active;
    if (errand) {
      errand.stopping = true;
      const settleMs = this.disposeSettleMs;
      const deadline = performance.now() + settleMs;
      // Withdraw while storage is still open, so no approval is left pending after shutdown.
      await this.withdrawApproval(errand, ERRAND_STOPPED_ACTOR_ID);
      errand.controller.abort();
      this.resolveHandBack(errand, "stopped");
      await this.settleWithin(errand.settled, deadline - performance.now());
    }
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close().catch(() => undefined);
    await this.settleWithin(this.idleClose, this.disposeSettleMs);
    if (!this.idleClose && this.interruptedBrowser && !this.interruptedBrowser.isClosed()) {
      await this.settleWithin(
        this.interruptedBrowser.close().catch(() => undefined),
        this.disposeSettleMs,
      );
    }
  }

  public async run(request: ToolInvokeRequest): Promise<BrowserErrandToolResult> {
    if (this.disposed) {
      throw new Error(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
    }
    const goal =
      typeof request.args.goal === "string" ? request.args.goal.trim().slice(0, BROWSER_ERRAND_GOAL_MAX_CHARS) : "";
    const turnId = request.turnId?.trim();
    const toolRunId = request.toolRunId?.trim();
    await this.assertAllowed();
    if (!turnId || !toolRunId) {
      throw new Error(BROWSER_ERRAND_NO_TURN_MESSAGE);
    }
    // Chat on the PC, or the operator's own account in one of their channels; anyone else, or an origin that can't be
    // read, is refused.
    const turnReaders = this.deps.origin;
    const origin = await resolveOwnedErrandOrigin(turnReaders, request.sessionId, turnId).catch(() => undefined);
    if (!origin) {
      throw new Error(BROWSER_ERRAND_OWNER_ONLY_MESSAGE);
    }
    if (!goal) {
      throw new Error(BROWSER_ERRAND_NO_GOAL_MESSAGE);
    }
    // Read once, before the browser opens: neither the tool's arguments nor a later change of the chat's model may
    // switch which model receives the screenshots.
    const codexModel = await turnReaders.turnCodexModel(request.sessionId, turnId);
    if (this.disposed) {
      throw new Error(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
    }
    if (this.active) {
      throw new Error(BROWSER_ERRAND_BUSY_MESSAGE);
    }
    const errand: ActiveErrand = {
      now: this.deps.now ?? Date.now,
      view: {
        errandId: randomUUID(),
        toolRunId,
        state: "running",
        stepCount: 0,
        stepText: "Starting",
        modelRequests: 0,
      },
      origin,
      controller: new AbortController(),
      handBackWaiters: new Set(),
      takenOverMs: 0,
      takeovers: 0,
      takeoversAtCapture: 0,
      windowClosed: false,
      approvalUnrecorded: false,
      awaitingApproval: false,
      stopping: false,
      deliveries: [],
      buttonsCleared: new Set(),
    };
    // Claimed before any await, so a second call in the same tick is refused.
    this.active = errand;
    this.remember(errand.view);
    const work = this.runClaimed(errand, request, { goal, turnId, toolRunId, codexModel });
    errand.settled = work.then(
      () => undefined,
      () => undefined,
    );
    return await work;
  }

  private async runClaimed(
    errand: ActiveErrand,
    request: ToolInvokeRequest,
    ids: { goal: string; turnId: string; toolRunId: string; codexModel?: string },
  ): Promise<BrowserErrandToolResult> {
    const onTurnAbort = (): void =>
      void this.stop(errand.view.errandId, ERRAND_STOPPED_ACTOR_ID).catch(() => undefined);
    request.signal?.addEventListener("abort", onTurnAbort, { once: true });
    try {
      if (request.signal?.aborted) {
        errand.controller.abort();
      }
      const browser = await this.acquireBrowser(errand.controller.signal);
      return await this.runWithBrowser(errand, browser, { request, ...ids });
    } catch (error) {
      this.finishView(errand, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      request.signal?.removeEventListener("abort", onTurnAbort);
      if (this.active === errand) {
        this.active = undefined;
      }
      this.scheduleIdleClose();
    }
  }

  /** Chrome text reads share the feature gate but never acquire a browser or open an action session. */
  public async canReadChromeHandoff(): Promise<boolean> {
    if (this.disposed) return false;
    const availability = await this.readAvailability();
    return !this.disposed && availability === "available";
  }

  private readAvailability() {
    return this.deps.readAvailability();
  }

  private async assertAllowed(): Promise<void> {
    const availability = await this.readAvailability();
    if (availability === "disabled") {
      throw new Error(BROWSER_ERRAND_DISABLED_MESSAGE);
    }
    if (availability === "remote_hardened") {
      throw new Error(BROWSER_ERRAND_REMOTE_HARDENED_MESSAGE);
    }
  }

  private async acquireBrowser(signal: AbortSignal): Promise<ErrandBrowserSession> {
    this.clearIdleTimer();
    if (this.idleClose) {
      // A busy profile may take longer to close than our shutdown grace. Stop can still cancel this wait.
      await Promise.race([this.idleClose, aborted(signal, this.idleClose)]);
      if (this.disposed) throw new Error(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
      signal.throwIfAborted();
    }
    if (this.interruptedBrowser && !this.interruptedBrowser.isClosed()) {
      throw new Error(BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE);
    }
    this.interruptedBrowser = undefined;
    if (this.browser && !this.browser.isClosed()) {
      const cached = this.browser;
      if (this.hasVerifiedGatewayEgress(cached)) return cached;
      this.browser = undefined;
      await cached.close().catch(() => undefined);
      throw new Error(BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE);
    }
    this.browser = undefined;
    let launched: ErrandBrowserSession;
    try {
      launched = await launchWithRetry(() => this.deps.launchBrowser(signal), signal);
    } catch (error) {
      const code = error instanceof ErrandBrowserLaunchError ? error.code : undefined;
      if (code === "profile_locked") throw new Error(BROWSER_ERRAND_PROFILE_LOCKED_MESSAGE, { cause: error });
      if (code === "chrome_missing") throw new Error(BROWSER_ERRAND_CHROME_MISSING_MESSAGE, { cause: error });
      throw new Error(BROWSER_ERRAND_LAUNCH_FAILED_MESSAGE, { cause: error });
    }
    if (this.disposed) {
      // Shutdown began while Chrome was starting: close it now so it never holds the profile past shutdown.
      await launched.close().catch(() => undefined);
      throw new Error(BROWSER_ERRAND_SHUTTING_DOWN_MESSAGE);
    }
    try {
      this.assertGatewayEgress(launched);
    } catch (error) {
      await launched.close().catch(() => undefined);
      throw error;
    }
    this.browser = launched;
    return launched;
  }

  private async runWithBrowser(
    errand: ActiveErrand,
    browser: ErrandBrowserSession,
    ids: { request: ToolInvokeRequest; goal: string; turnId: string; toolRunId: string; codexModel?: string },
  ): Promise<BrowserErrandToolResult> {
    const { request, turnId, toolRunId } = ids;
    const signal = errand.controller.signal;
    const { searchWeb } = this.deps;
    const realNow = errand.now;
    const offClosed = browser.onClosed(() => {
      errand.windowClosed = true;
      errand.controller.abort();
      this.resolveHandBack(errand, "stopped");
    });
    const offOverlay = browser.overlay.onEvent((event) => this.onOverlayEvent(errand, browser, event, realNow));
    const gate = (this.deps.createGate ?? createErrandApprovalGate)({
      ...this.gateDependencies,
      sessionId: request.sessionId,
      turnId,
      toolRunId,
      ...(request.runId ? { runId: request.runId } : {}),
      ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
      browser,
      signal,
      now: realNow,
      origin: errand.origin,
    });
    errand.gate = gate;
    const hooks = errandLoopApprovalHooks(gate);
    let lastThumbnailStep = -ERRAND_THUMBNAIL_EVERY_STEPS;
    let lastPublishedThumbnailStep = Number.NEGATIVE_INFINITY;
    const upload = async (fileName: string, png: Buffer): Promise<string> =>
      (
        await this.gateDependencies.attachments.upload({
          sessionId: request.sessionId,
          fileName,
          mimeType: "image/png",
          bytes: png,
          analysis: "skip",
        })
      ).attachmentId;

    let revision = 0;
    let saveFailed = false;
    let interrupted: InterruptedBrowserAction | undefined;
    const loopDeps: ErrandLoopDeps = {
      codexModel: ids.codexModel,
      onInterruptedBrowserAction: (stage) => {
        interrupted = stage;
      },
      tunedBudget: process.env.GOATCITADEL_ERRAND_TUNED_BUDGET === "1",
      parallelSearch: process.env.GOATCITADEL_ERRAND_PARALLEL_SEARCH === "1",
      finishRequested: () => !!errand.finishing,
      observationRevision: () => browser.navigationRevision(),
      verifyPage:
        errand.origin.kind === "pc"
          ? createPageVerifier(browser, () => {
              this.assertGatewayEgress(browser);
              return (
                !errand.stopping &&
                !errand.finishing &&
                errand.takeovers === errand.takeoversAtCapture &&
                errand.view.state === "running"
              );
            })
          : undefined,
      onResearch: async (research, changed) => {
        if (changed && this.checkpoints && !saveFailed) {
          try {
            await this.checkpoints.save(request, errand.view.errandId, ++revision, research);
          } catch {
            saveFailed = true;
          }
        }
        errand.view.research = { ...research, saveFailed, finishing: errand.finishing };
      },
      callModel: async (modelRequest) => {
        errand.view.modelRequests += 1;
        return await this.deps.callModel(modelRequest, {
          errandId: errand.view.errandId,
          sessionId: request.sessionId,
          turnId,
          ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
        });
      },
      browser: this.pausable(errand, browser),
      ...(searchWeb
        ? {
            searchWeb: (query: string, searchSignal: AbortSignal) =>
              searchWeb({
                query,
                sessionId: request.sessionId,
                ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
                signal: searchSignal,
                ...(request.policyContext?.agentCeiling === undefined
                  ? {}
                  : { agentCeiling: request.policyContext.agentCeiling }),
              }),
          }
        : {}),
      requestApproval: async (input) => {
        if (errand.stopping || signal.aborted) return "stopped";
        errand.awaitingApproval = true;
        errand.view.state = "waiting_on_you";
        try {
          const answer = await hooks.requestApproval(input);
          // Stop started while the decision came in: the approval is not acted on.
          return errand.stopping ? "stopped" : answer;
        } catch (error) {
          // The approval could not be recorded or withdrawn; the errand must not act without one.
          stopApprovalUnrecorded(errand, error);
          await this.settleWithin(
            gate.withdrawPending(ERRAND_STOPPED_ACTOR_ID).catch(() => undefined),
            this.disposeSettleMs,
          );
          return "stopped";
        } finally {
          errand.awaitingApproval = false;
          this.settleState(errand);
          // Answered, from whichever surface: the channel messages that asked lose their buttons.
          this.clearAnsweredButtons(errand);
        }
      },
      afterApprovedAction: async (png) => {
        try {
          await hooks.afterApprovedAction(png);
        } catch (error) {
          // The approved action's "after" evidence could not be stored: stop rather than act on without it. The
          // rethrow ends the loop, which sees the abort and reports "stopped", not the raw storage error.
          stopApprovalUnrecorded(errand, error);
          throw new Error(BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY, { cause: error });
        }
      },
      lastDenialReason: hooks.lastDenialReason,
      approvedNavigationRevision: hooks.approvedNavigationRevision,
      waitForHandBack: (reason) => this.waitForHandBack(errand, browser, reason),
      onProgress: (progress: ErrandProgress) => {
        errand.view.stepCount = progress.step;
        errand.view.stepText = progress.text;
        if (progress.modelScreenshotPng && progress.step - lastThumbnailStep >= ERRAND_THUMBNAIL_EVERY_STEPS) {
          const thumbnailStep = progress.step;
          lastThumbnailStep = thumbnailStep;
          // Progress images are best effort. They must not hold the active slot open after the loop returns.
          void upload("errand-step.png", progress.modelScreenshotPng)
            .then((attachmentId) => {
              if (errand.view.state !== "finished" && thumbnailStep > lastPublishedThumbnailStep) {
                lastPublishedThumbnailStep = thumbnailStep;
                errand.view.thumbnailAttachmentId = attachmentId;
              }
            })
            .catch(() => undefined);
        }
        if (errand.view.state === "running") {
          void this.renderDriving(browser, `${ERRAND_BANNER_TEXT} · step ${progress.step}`).catch(() => undefined);
        }
      },
      // Exclude overlay takeovers. The loop separately pauses its budget around approval and hand-over waits.
      now: () => {
        const currentTime = realNow();
        const activeTakeoverMs = errand.takenOverSince === undefined ? 0 : currentTime - errand.takenOverSince;
        return currentTime - errand.takenOverMs - activeTakeoverMs;
      },
      signal,
    };

    try {
      await this.renderDriving(browser, ERRAND_BANNER_TEXT);
      const loopOutcome = await (this.deps.runLoop ?? runErrandLoop)(loopDeps, {
        goal: ids.goal,
        scope: browserErrandScopeOf(ids.request.args),
      });
      let finalScreenshotAttachmentId: string | undefined;
      if (loopOutcome.finalScreenshotPng && !errand.windowClosed) {
        finalScreenshotAttachmentId = await upload("errand-final.png", loopOutcome.finalScreenshotPng).catch(
          () => undefined,
        );
      }
      if (finalScreenshotAttachmentId) {
        errand.view.finalAttachmentId = finalScreenshotAttachmentId;
      }
      const withdrawalUnconfirmed = errand.approvalWithdrawal && !(await errand.approvalWithdrawal);
      const outcome: ErrandOutcome = errand.windowClosed
        ? { ...loopOutcome, status: "window_closed", summary: BROWSER_ERRAND_WINDOW_CLOSED_SUMMARY }
        : errand.approvalUnrecorded
          ? { ...loopOutcome, summary: BROWSER_ERRAND_APPROVAL_UNRECORDED_SUMMARY }
          : withdrawalUnconfirmed
            ? { ...loopOutcome, summary: BROWSER_ERRAND_APPROVAL_WITHDRAWAL_UNCONFIRMED_SUMMARY }
            : loopOutcome;
      if (outcome.research) errand.view.research = { ...outcome.research, saveFailed };
      const summary =
        interrupted === "approved"
          ? `${outcome.summary} The approved action may have run. Check the result before trying again.`
          : outcome.summary;
      this.finishView(errand, outcome.status, summary);
      // A disposed service (the Gateway is shutting down) sends nothing more to channels.
      if (!this.disposed) {
        void this.channelReplies?.notices
          ?.finished(errand.origin, {
            sessionId: request.sessionId,
            ...(finalScreenshotAttachmentId ? { finalScreenshotAttachmentId } : {}),
          })
          .catch(warnErrandNoticeFailure(errand.origin.kind === "channel" ? errand.origin.connectionId : undefined));
      }
      errand.view.stepCount = outcome.steps;
      errand.view.modelRequests = outcome.modelRequests;
      return {
        outcome: outcome.status,
        ...(errand.view.research ? { research: errand.view.research } : {}),
        ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}),
        summary,
        steps: outcome.steps,
        modelRequests: outcome.modelRequests,
        visitedUrls: [...outcome.visitedUrls],
        ...(finalScreenshotAttachmentId ? { finalScreenshotAttachmentId } : {}),
      };
    } finally {
      // A delivery recorded after its approval was answered loses its buttons when the errand ends.
      this.clearAnsweredButtons(errand);
      offClosed();
      offOverlay();
      if (interrupted && this.browser === browser) {
        // Never lend out a window with an unresolved action or a page we cannot safely capture.
        this.browser = undefined;
        this.interruptedBrowser = browser;
        this.closeUnusedBrowser(browser);
      } else if (!browser.isClosed()) {
        // The window stays on the final page with GoatCitadel's overlay gone.
        await browser.overlay.render({ mode: "hidden" }).catch(() => undefined);
      }
      if (browser.isClosed() && this.browser === browser) {
        this.browser = undefined;
      }
    }
  }

  /** While the operator has taken over, the loop waits before it looks at or touches the page again. */
  private pausable(errand: ActiveErrand, browser: ErrandBrowserSession): ErrandLoopDeps["browser"] {
    const untilHandedBack = async (): Promise<void> => {
      if (errand.takenOverSince !== undefined && !errand.controller.signal.aborted) {
        await new Promise<"resumed" | "stopped">((resolve) => errand.handBackWaiters.add(resolve));
      }
    };
    return {
      overlay: browser.overlay,
      currentUrl: () => browser.currentUrl(),
      describeTarget: (x, y) => browser.describeTarget(x, y),
      describeFocused: () => browser.describeFocused(),
      captureForPeople: () => browser.captureForPeople(),
      captureForModel: async () => {
        while (errand.takenOverSince !== undefined && !errand.controller.signal.aborted) {
          await untilHandedBack();
        }
        errand.controller.signal.throwIfAborted();
        this.assertGatewayEgress(browser);
        errand.takeoversAtCapture = errand.takeovers;
        return await browser.captureForModel();
      },
      runActions: async (actions, beforeAction) => {
        await untilHandedBack();
        if (errand.stopping || errand.controller.signal.aborted) return { ran: 0, halted: true };
        this.assertGatewayEgress(browser);
        const batchTakeovers = errand.takeovers;
        if (batchTakeovers !== errand.takeoversAtCapture) {
          // The operator took over after the screenshot this batch was planned from, so the page may have changed:
          // none of it runs, and the loop looks again before the next plan.
          return { ran: 0, halted: true, error: ERRAND_PLANNED_BEFORE_TAKEOVER_MESSAGE };
        }
        if (errand.finishing) return { ran: 0, halted: true };
        errand.dispatching = true;
        try {
          return await browser.runActions(actions, async (action, index) => {
            // A Take over mid-batch stops the rest of it: wait for Hand back, then let the model look again.
            if (errand.takenOverSince !== undefined) {
              await untilHandedBack();
              return "halt";
            }
            if (errand.stopping || errand.takeovers !== batchTakeovers) {
              return "halt";
            }
            const decision = await beforeAction(action, index);
            this.assertGatewayEgress(browser);
            // Re-checked after the (possibly long) approval wait, right before the action is dispatched.
            if (errand.stopping) {
              return "halt";
            }
            if (errand.takeovers !== batchTakeovers || errand.takenOverSince !== undefined) {
              // The operator took over while the approval was prepared or awaited: the page may have changed, so the
              // action is not dispatched; wait for Hand back and let the model look again.
              await untilHandedBack();
              return "halt";
            }
            if (decision === "halt") return decision;
            return {
              ...(typeof decision === "object" ? decision : {}),
              canDispatch: () =>
                !errand.stopping &&
                !errand.controller.signal.aborted &&
                errand.takeovers === batchTakeovers &&
                errand.takenOverSince === undefined &&
                (typeof decision !== "object" || decision.canDispatch?.() !== false) &&
                this.hasVerifiedGatewayEgress(browser),
            };
          });
        } finally {
          errand.dispatching = false;
        }
      },
    };
  }

  private hasVerifiedGatewayEgress(browser: ErrandBrowserSession): boolean {
    return this.deps.hasGatewayEgress(browser);
  }

  private assertGatewayEgress(browser: ErrandBrowserSession): void {
    if (!this.hasVerifiedGatewayEgress(browser)) {
      throw new Error(BROWSER_ERRAND_UNVERIFIED_EGRESS_MESSAGE);
    }
  }

  private onOverlayEvent(
    errand: ActiveErrand,
    browser: ErrandBrowserSession,
    event: ErrandOverlayEvent,
    now: () => number,
  ) {
    if (errand.stopping || errand.controller.signal.aborted || errand.view.state === "finished") return;
    switch (event.type) {
      case "stop":
        void this.stop(errand.view.errandId, ERRAND_WINDOW_ACTOR_ID).catch(() => undefined);
        return;
      case "take_over":
        if (errand.takenOverSince === undefined && errand.handBackWaiters.size === 0) {
          errand.takenOverSince = now();
          errand.takeovers += 1;
          errand.view.state = "taken_over";
          void browser.overlay
            .render({ mode: "taken_over", bannerText: ERRAND_TAKEN_OVER_BANNER_TEXT })
            // Best-effort: the banner is cosmetic; the pause itself is enforced by the Gateway.
            .catch(() => undefined);
        }
        return;
      case "hand_back":
        if (errand.takenOverSince !== undefined) {
          errand.takenOverMs += now() - errand.takenOverSince;
          errand.takenOverSince = undefined;
        }
        this.resolveHandBack(errand, "resumed");
        errand.view.state = errand.awaitingApproval ? "waiting_on_you" : "running";
        void this.renderDriving(browser, ERRAND_BANNER_TEXT).catch(() => undefined);
        return;
    }
  }

  private async waitForHandBack(
    errand: ActiveErrand,
    browser: ErrandBrowserSession,
    reason: "sign_in" | "bot_check" | "operator",
  ): Promise<"resumed" | "stopped"> {
    if (errand.controller.signal.aborted) {
      return "stopped";
    }
    errand.view.state = reason === "operator" ? "taken_over" : "waiting_on_you";
    if (reason === "operator") {
      delete errand.view.handOverReason;
    } else {
      errand.view.handOverReason = reason;
    }
    // Wait before drawing the banner, so a Stop, window close or Hand back during the render still reaches this wait.
    const handedBack = new Promise<"resumed" | "stopped">((resolve) => errand.handBackWaiters.add(resolve));
    await browser.overlay
      .render(
        reason === "sign_in"
          ? { mode: "sign_in", bannerText: ERRAND_SIGN_IN_BANNER_TEXT }
          : { mode: "taken_over", bannerText: ERRAND_TAKEN_OVER_BANNER_TEXT },
      )
      .catch(() => undefined);
    if (errand.controller.signal.aborted) {
      this.resolveHandBack(errand, "stopped");
    }
    // A sign-in or bot-check pause tells the operator's channel, unless Stop already ended it during the render; the
    // notice is withdrawn once the pause ends.
    const cancelNotice =
      reason === "operator" || errand.controller.signal.aborted
        ? undefined
        : this.channelReplies?.notices?.signInPaused(errand.origin, reason);
    // Only a bot-check pause takes the operator's pointer from another device, and only for as long as it lasts.
    const endRemotePointer = startRemotePointer(errand, browser, reason);
    try {
      return await handedBack;
    } finally {
      cancelNotice?.();
      await endRemotePointer();
    }
  }

  /**
   * Takes the buttons off every channel message this errand has asked with so far, once each; it runs when an approval
   * is answered, so none of them is still waiting. Best effort, in the background, never failing the errand.
   */
  private clearAnsweredButtons(errand: ActiveErrand): void {
    void this.clearDeliveredButtons(errand, errand.deliveries).catch(warnErrandButtonClearFailure);
  }

  private async clearDeliveredButtons(
    errand: ActiveErrand | undefined,
    deliveries: readonly ErrandTrackedDelivery[],
  ): Promise<void> {
    const clearButtons = this.channelReplies?.clearButtons;
    if (!clearButtons || this.disposed) return;
    const ready = await Promise.all(
      deliveries.map(async (item): Promise<ErrandTrackedDelivery | undefined> => {
        if (item.buttons !== true || errand?.buttonsCleared.has(item.deliveryRunId)) return undefined;
        let messageId: string | undefined;
        try {
          messageId = (await item.providerMessageId?.())?.trim();
        } catch (error) {
          warnErrandButtonClearFailure(error);
          return undefined;
        }
        // An unfinished send is not a cleanup attempt. The post-completion hook will revisit it.
        if (!messageId || errand?.buttonsCleared.has(item.deliveryRunId)) return undefined;
        errand?.buttonsCleared.add(item.deliveryRunId);
        return { ...item, providerMessageId: async () => messageId };
      }),
    );
    const delivered = ready.filter((item): item is ErrandTrackedDelivery => item !== undefined);
    if (!this.disposed && delivered.length > 0) await clearButtons(delivered);
  }

  private resolveHandBack(errand: ActiveErrand, answer: "resumed" | "stopped"): void {
    const waiters = [...errand.handBackWaiters];
    errand.handBackWaiters.clear();
    delete errand.view.handOverReason;
    for (const resolve of waiters) {
      resolve(answer);
    }
  }

  private settleState(errand: ActiveErrand): void {
    if (errand.view.state !== "finished") {
      errand.view.state = errand.takenOverSince !== undefined ? "taken_over" : "running";
    }
  }

  /** Never rejects. */
  private async renderDriving(browser: ErrandBrowserSession, bannerText: string): Promise<void> {
    await browser.overlay
      .render({ mode: "driving", bannerText, cursor: { ...VIEWPORT_CENTER } })
      // Best-effort: the banner is cosmetic and never stops the errand.
      .catch(() => undefined);
  }

  private finishView(errand: ActiveErrand, outcome: ErrandOutcome["status"], summary: string): void {
    errand.view.state = "finished";
    errand.view.outcome = outcome;
    errand.view.summary = summary;
  }

  private remember(view: ErrandStatusView): void {
    this.views.set(view.toolRunId, view);
    while (this.views.size > STATUS_HISTORY_LIMIT) {
      const oldest = this.views.keys().next().value;
      if (oldest === undefined) break;
      this.views.delete(oldest);
    }
  }

  private withdrawApproval(errand: ActiveErrand, actorId: string): Promise<boolean> {
    return (errand.approvalWithdrawal ??= (async () => {
      if (!errand.gate) return true;
      let confirmed = false;
      await this.settleWithin(
        errand.gate.withdrawPending(actorId).then(
          () => {
            confirmed = true;
          },
          () => undefined,
        ),
        this.disposeSettleMs,
      );
      if (!confirmed) {
        // eslint-disable-next-line no-console -- record the unconfirmed withdrawal without provider or approval details.
        console.warn("[goatcitadel] browser errand approval withdrawal was not confirmed", {
          errandId: errand.view.errandId,
        });
      }
      return confirmed;
    })());
  }

  private async settleWithin(settled: Promise<void> | undefined, ms: number): Promise<void> {
    if (!settled || ms <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
    try {
      await Promise.race([settled, bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private closeUnusedBrowser(browser: ErrandBrowserSession): void {
    this.idleClose = browser
      .close()
      .catch(() => undefined)
      .finally(() => {
        if (this.interruptedBrowser === browser && browser.isClosed()) this.interruptedBrowser = undefined;
        this.idleClose = undefined;
      });
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (!this.browser || this.active || this.disposed) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active) return;
      const browser = this.browser;
      this.browser = undefined;
      if (browser) this.closeUnusedBrowser(browser);
    }, this.deps.idleCloseMs ?? ERRAND_IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }
}
