import { ConflictError, NotFoundError } from "@goatcitadel/contracts";
import type {
  ApprovalCreateInput,
  ApprovalRequest,
  ApprovalResolveInput,
  ChatAttachmentRecord,
  RealtimeEvent,
} from "@goatcitadel/contracts";
import type { ErrandBrowserSession, ErrandOverlayPoint, ErrandTargetInfo } from "@goatcitadel/policy-engine";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { ApprovalCreateCommitHook } from "../approval-lifecycle-service.js";
import { withCanonicalApprovalOutcome } from "../approval-canonical-outcome.js";
import { withTimeout } from "../improvement-common.js";
import {
  DESKTOP_ERRAND_APPROVAL_KIND,
  ERRAND_APPROVAL_KIND,
  ERRAND_APPROVAL_TTL_MS,
  ERRAND_ESCALATE_AFTER_MS,
} from "./errand-constants.js";
import type {
  DesktopDispatchOutcome,
  DesktopErrandLoopDeps,
  DesktopEvidenceCapture,
  DesktopEvidenceFrame,
} from "./errand-desktop-action.js";
import { persistableUrl, unknownTarget, type ErrandApprovalInput, type ErrandLoopDeps } from "./errand-loop.js";
import type { ErrandOrigin } from "./errand-origin.js";
import type { ErrandEscalationStage } from "./errand-escalation.js";

export { ERRAND_APPROVAL_KIND };
export const ERRAND_TOOL_NAME = "browser.errand";
export const ERRAND_WINDOW_ACTOR_ID = "operator:errand-window";
export const ERRAND_STOPPED_ACTOR_ID = "system:errand-stopped";
export const ERRAND_PAGE_CHANGED_TITLE = "The page changed. Approve again?";
/** How often the gate re-reads the approval record; realtime events only wake it sooner. */
export const ERRAND_APPROVAL_POLL_MS = 500;
export const ERRAND_APPROVAL_WITHDRAW_TIMEOUT_MS = 5_000;
const ERRAND_APPROVAL_READ_TIMEOUT_MS = 5_000;
const ERRAND_APPROVAL_READ_TIMEOUT_MESSAGE = "Errand approval decision read timed out.";
const ERRAND_APPROVAL_BROWSER_TIMEOUT_MESSAGE = "Errand browser approval verification timed out.";
const ERRAND_APPROVAL_CREATION_TIMEOUT_MESSAGE = "Errand approval creation timed out.";
const ERRAND_APPROVAL_RECEIPT_TIMEOUT_MESSAGE = "Errand approval receipt write timed out.";
const ERRAND_AFTER_EVIDENCE_UPLOAD_TIMEOUT_MS = 3_000;

const waitForReceipt = (writing: Promise<void>) =>
  withTimeout(
    writing,
    ERRAND_AFTER_EVIDENCE_UPLOAD_TIMEOUT_MS + ERRAND_APPROVAL_READ_TIMEOUT_MS,
    ERRAND_APPROVAL_RECEIPT_TIMEOUT_MESSAGE,
  );
/** How far the target's box may move between the request and the decision and still count as the same target. */
export const ERRAND_TARGET_RECT_TOLERANCE_PX = 24;
const APPROVAL_BANNER_TEXT = "Waiting for your OK";
/** How many times the gate asks again after the page changed under an approval before it gives up. */
export const ERRAND_MAX_PAGE_CHANGED_REASKS = 3;
export const ERRAND_PAGE_KEPT_CHANGING_REASON = "The page kept changing, so GoatCitadel didn't act.";
export const ERRAND_APPROVAL_IN_FLIGHT_MESSAGE =
  "An errand approval is already waiting for a decision; the errand asks for one approval at a time.";

export type ErrandApprovalAnswer = "approved" | "denied" | "expired" | "stopped";

export interface ErrandApprovalRuntime {
  createApproval(input: ApprovalCreateInput, onCreated?: ApprovalCreateCommitHook): Promise<ApprovalRequest>;
  resolveApproval(approvalId: string, input: ApprovalResolveInput): Promise<unknown>;
  withdrawApproval(approvalId: string, actorId: string): Promise<void>;
}

export interface ErrandAttachmentUploader {
  upload(input: {
    sessionId: string;
    fileName: string;
    mimeType: "image/png";
    bytes: Buffer;
    analysis: "skip";
  }): Promise<Pick<ChatAttachmentRecord, "attachmentId" | "sha256">>;
}

export interface ErrandRealtimeSource {
  subscribeRealtime(listener: (event: RealtimeEvent) => void): () => void;
}

export interface ErrandApprovalGateDeps {
  sessionId: string;
  turnId: string;
  runId?: string;
  durableRunId?: string;
  toolRunId: string;
  workspaceId?: string;
  browser: Pick<
    ErrandBrowserSession,
    | "overlay"
    | "describeTargetBeneathOverlay"
    | "describeFocusedBeneathOverlay"
    | "currentUrl"
    | "navigationRevision"
    | "captureForModel"
  >;
  approvals: ErrandApprovalRuntime;
  /** The authority for decisions (`approvals.get`), plus the event log and Chat's inline approval rows. */
  storage: Pick<AsyncStorage, "approvals" | "approvalEvents" | "chatInlineApprovals">;
  attachments: ErrandAttachmentUploader;
  /** A wake hint only; the stored approval record decides. */
  realtime: ErrandRealtimeSource;
  signal: AbortSignal;
  now(): number;
  /** Where the errand was started; with `escalate`, decides when an approval also goes beyond the window and Chat. */
  origin?: ErrandOrigin;
  /**
   * Sends a waiting approval out beyond the window and Chat: stage "asked" at once (channel errands only), stage
   * "waited" after ERRAND_ESCALATE_AFTER_MS (every errand). Never awaited by the gate; the "waited" timer is cancelled
   * once the approval is decided or the errand stops.
   */
  escalate?: (approval: ApprovalRequest, origin: ErrandOrigin, stage: ErrandEscalationStage) => Promise<void>;
}

export interface ErrandApprovalGate {
  /**
   * Asks the operator and waits for the decision. Single-flight: one request at a time (the errand loop awaits each);
   * a second call while one is in flight rejects with ERRAND_APPROVAL_IN_FLIGHT_MESSAGE.
   */
  request(input: ErrandApprovalInput): Promise<ErrandApprovalAnswer>;
  /** Withdraws the approval the gate is waiting on, if any. */
  withdrawPending(actorId: string): Promise<void>;
  /** Records the after screenshot against the most recently approved request. */
  recordAfterScreenshot(png: Buffer): Promise<void>;
  /** Whether the stored approval record is still pending; a record that cannot be read counts as not pending. */
  isPending(approvalId: string): Promise<boolean>;
  /** The approval the gate is waiting on right now, if any. */
  pendingApprovalId(): string | undefined;
  /** Why the last `request` returned "denied" without an operator deny, for the errand summary; else undefined. */
  readonly lastReason: string | undefined;
  approvedNavigationRevision(): number | undefined;
}

interface Asked {
  approval: ApprovalRequest;
  approvalId: string;
  input: ErrandApprovalInput;
  origin: string;
  navigationRevision: number;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function isReadable(target: ErrandTargetInfo): boolean {
  return target.text.trim() !== "" || target.role.trim() !== "";
}

/** A password, one-time-code or unreadable (opaque) surface the operator did not approve as one. */
function becameSensitive(expected: ErrandTargetInfo, actual: ErrandTargetInfo): boolean {
  return (
    (actual.isPasswordLike && !expected.isPasswordLike) ||
    (actual.isOneTimeCode && !expected.isOneTimeCode) ||
    (actual.isOpaque && !expected.isOpaque)
  );
}

function sameTarget(
  expected: ErrandTargetInfo,
  actual: ErrandTargetInfo | null,
  targetsFocus: boolean,
  nothingFocused = false,
): boolean {
  // Approved with nothing focused: the key lands on the page itself, and the approval holds only while that is still so.
  if (nothingFocused) {
    return actual === null;
  }
  // A key press requires the approved node's identity even if it has no readable label.
  if (targetsFocus && expected.backendNodeId === undefined) {
    return false;
  }
  if (!isReadable(expected) && expected.backendNodeId === undefined) {
    // Nothing readable was approved: it is the same only while nothing readable or sensitive has appeared there.
    return actual === null || (!isReadable(actual) && !becameSensitive(expected, actual));
  }
  if (!actual || actual.text !== expected.text || actual.role !== expected.role || becameSensitive(expected, actual)) {
    return false;
  }
  // Another element with the same text, role and box (a second, identical field) is still a different target.
  if (expected.backendNodeId !== undefined && actual.backendNodeId !== expected.backendNodeId) {
    return false;
  }
  const a = expected.rect;
  const b = actual.rect;
  return [a.x - b.x, a.y - b.y, a.width - b.width, a.height - b.height].every(
    (delta) => Math.abs(delta) <= ERRAND_TARGET_RECT_TOLERANCE_PX,
  );
}

function answerFor(approval: ApprovalRequest): ErrandApprovalAnswer {
  if (approval.status === "approved") {
    return "approved";
  }
  switch (approval.resolutionOutcome) {
    case "expired":
      return "expired";
    case "withdrawn":
      return "stopped";
    default:
      return "denied";
  }
}

export function createErrandApprovalGate(deps: ErrandApprovalGateDeps): ErrandApprovalGate {
  return createGate(deps, deps.browser);
}

type DesktopApprovalInput = Parameters<DesktopErrandLoopDeps["requestApproval"]>[0];
type ApprovalEventInput = Parameters<AsyncStorage["approvalEvents"]["append"]>[0];

interface ErrandApprovalReceipt {
  approvalId: string;
  receipt?: ApprovalEventInput;
  writing?: Promise<void>;
}

interface DesktopApprovedAction extends ErrandApprovalReceipt {
  frame: DesktopEvidenceFrame;
}

interface BrowserApprovedAction extends ErrandApprovalReceipt {
  afterPageUrl?: string;
}

async function persistApprovalReceipt(
  approvalEvents: AsyncStorage["approvalEvents"],
  approval: ErrandApprovalReceipt,
  build: () => Promise<ApprovalEventInput>,
): Promise<void> {
  if (approval.writing) return approval.writing;
  const persist = async () => {
    const receipt = approval.receipt;
    if (receipt) {
      const events = await withTimeout(
        approvalEvents.listByApprovalId(approval.approvalId),
        ERRAND_APPROVAL_READ_TIMEOUT_MS,
        "Errand approval receipt lookup timed out.",
      );
      if (events.some(({ eventType }) => eventType === receipt.eventType)) return;
    }
    approval.receipt = receipt ?? (await build());
    await approvalEvents.append(approval.receipt);
  };
  approval.writing = persist().catch((error: unknown) => {
    approval.writing = undefined;
    throw error;
  });
  return approval.writing;
}

export function createDesktopErrandApprovalGate(deps: Omit<ErrandApprovalGateDeps, "browser" | "escalate">) {
  const { requestDesktop, recordDispatch, withdrawPending } = createGate(deps);
  return { request: requestDesktop, recordDispatch, withdrawPending };
}

function createGate(deps: Omit<ErrandApprovalGateDeps, "browser">, browser?: ErrandApprovalGateDeps["browser"]) {
  const { storage, signal, sessionId, origin: errandOrigin, escalate } = deps;
  const { approvalEvents } = storage;
  const errandCancelled = () => signal.aborted;
  const uploadEvidence = (fileName: "errand-before.png" | "errand-after.png", bytes: Buffer) =>
    deps.attachments.upload({ sessionId, fileName, mimeType: "image/png", bytes, analysis: "skip" });
  const uploadAfterEvidence = (png: Buffer) =>
    withTimeout(
      uploadEvidence("errand-after.png", png),
      ERRAND_AFTER_EVIDENCE_UPLOAD_TIMEOUT_MS,
      "Errand after-image upload timed out.",
    );
  const requireBrowser = () => {
    if (!browser) throw new Error("This approval requires a browser surface.");
    return browser;
  };
  let pendingId: string | undefined;
  let pendingCleanupId: string | undefined;
  let approvalCreation: Promise<ApprovalRequest> | undefined;
  let browserApproved: BrowserApprovedAction | undefined;
  let approvedNavigationRevision: number | undefined;
  let desktopApproved: DesktopApprovedAction | undefined;
  const wakers = new Set<() => void>();
  const wakeAll = (): void => {
    for (const wake of [...wakers]) {
      wake();
    }
  };

  const onAbort = (): void => wakeAll();
  signal.addEventListener("abort", onAbort, { once: true });

  /** Listens for this request's decision hints until the returned function is called. */
  const listen = (approvalId: string): (() => void) => {
    return deps.realtime.subscribeRealtime((event) => {
      if (event.eventType === "approval_resolved" && event.payload.approvalId === approvalId) {
        wakeAll();
      }
    });
  };

  const sleep = (): Promise<void> =>
    new Promise((resolve) => {
      if (errandCancelled()) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ERRAND_APPROVAL_POLL_MS);
      wakers.add(done);
    });

  const withdraw = async (approvalId: string, actorId: string): Promise<boolean> => {
    try {
      await withTimeout(
        deps.approvals.withdrawApproval(approvalId, actorId),
        ERRAND_APPROVAL_WITHDRAW_TIMEOUT_MS,
        "Errand approval withdrawal timed out.",
      );
      return true;
    } catch (error) {
      if (!(error instanceof ConflictError)) {
        throw error;
      }
      return false;
    }
  };

  const withdrawAndClearCleanup = async (approvalId: string, actorId: string): Promise<void> => {
    await withdraw(approvalId, actorId);
    if (pendingCleanupId === approvalId) pendingCleanupId = undefined;
  };

  const retireAbandonedApproval = async (approvalId: string, settled: boolean): Promise<boolean> => {
    pendingCleanupId = approvalId;
    try {
      await withdrawAndClearCleanup(approvalId, ERRAND_STOPPED_ACTOR_ID);
      return true;
    } catch (error) {
      if (error instanceof NotFoundError) {
        if (settled && pendingCleanupId === approvalId) pendingCleanupId = undefined;
      } else {
        // eslint-disable-next-line no-console -- failed withdrawal remains eligible for retry.
        console.warn("[goatcitadel] abandoned errand approval could not be withdrawn", { approvalId });
      }
      return false;
    }
  };

  const waitWhileActive = async <T>(
    operation: () => Promise<T>,
    timeoutMessage = ERRAND_APPROVAL_READ_TIMEOUT_MESSAGE,
  ): Promise<T | undefined> => {
    if (errandCancelled()) return undefined;
    let onAbort = (): void => undefined;
    const cancelled = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await withTimeout(Promise.race([operation(), cancelled]), ERRAND_APPROVAL_READ_TIMEOUT_MS, timeoutMessage);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  /** Waits for a decision; undefined means the errand was stopped (the approval is withdrawn). */
  const waitForDecision = async (
    approvalId: string,
    isCurrent?: () => Promise<boolean>,
    onWithheldApproval?: (approval: ApprovalRequest) => Promise<void>,
  ): Promise<ApprovalRequest | undefined> => {
    const readApproval = () => storage.approvals.get(approvalId);
    const stopWaiting = async (): Promise<undefined> => {
      if (!(await withdraw(approvalId, ERRAND_STOPPED_ACTOR_ID)) && onWithheldApproval) {
        const decided = await withTimeout(
          readApproval(),
          ERRAND_APPROVAL_READ_TIMEOUT_MS,
          ERRAND_APPROVAL_READ_TIMEOUT_MESSAGE,
        );
        if (decided.status === "approved") await onWithheldApproval(decided);
      }
      return undefined;
    };
    try {
      for (;;) {
        const decided = await waitWhileActive(async () => {
          const current = await readApproval();
          if (errandCancelled()) return undefined;
          return withCanonicalApprovalOutcome(storage, current);
        });
        if (!decided) return await stopWaiting();
        if (decided.status !== "pending") {
          if (onWithheldApproval && decided.status === "approved") {
            const currentFrame = !isCurrent || (await waitWhileActive(isCurrent).catch(() => false));
            if (errandCancelled() || !currentFrame) {
              await onWithheldApproval(decided);
              return undefined;
            }
          }
          return decided;
        }
        if (isCurrent && !(await waitWhileActive(isCurrent).catch(() => false))) {
          return await stopWaiting();
        }
        await sleep();
      }
    } catch (error) {
      pendingCleanupId = approvalId;
      // Preserve the decision-read failure. If storage is still unavailable, Stop or shutdown can retry withdrawal.
      await withdrawAndClearCleanup(approvalId, ERRAND_STOPPED_ACTOR_ID).catch(() => undefined);
      throw error;
    }
  };

  /** Reads the driving banner shown before the first card, so it can be put back once the operator approves. */
  const readDrivingBanner = (): Promise<string | null> =>
    requireBrowser()
      .overlay.snapshot()
      .then((snapshot) => (snapshot.mode === "driving" ? snapshot.bannerText : null))
      .catch(() => null);

  /**
   * Draws the window's approval card once the driving banner was read. The card is a convenience: when the overlay
   * cannot draw (render rejects), Chat still shows the approval. Returns a function that cancels a card not yet drawn.
   */
  const showCard = (
    drivingBanner: Promise<string | null>,
    approvalId: string,
    input: ErrandApprovalInput,
    title: string,
  ): { shown: Promise<void>; cancel: () => void } => {
    const card = new AbortController();
    const shown = drivingBanner.then(async () => {
      if (card.signal.aborted) {
        return;
      }
      await requireBrowser()
        .overlay.render(
          {
            mode: "approval",
            bannerText: APPROVAL_BANNER_TEXT,
            cursor: { x: input.target.x, y: input.target.y },
            requestId: approvalId,
            title,
            body: input.body,
            targetRect: input.target.rect,
          },
          card.signal,
        )
        .catch(() => undefined);
    });
    return {
      shown,
      cancel: () => card.abort(),
    };
  };

  /** Puts the driving banner back after an approval, before the loop acts. */
  const restoreDriving = async (
    drivingBanner: Promise<string | null>,
    shown: Promise<void>,
    input: ErrandApprovalInput,
  ): Promise<void> => {
    const bannerText = await waitWhileActive(async () => {
      await shown;
      return drivingBanner;
    }, ERRAND_APPROVAL_BROWSER_TIMEOUT_MESSAGE);
    if (bannerText != null) {
      const cursor: ErrandOverlayPoint = { x: input.target.x, y: input.target.y };
      await waitWhileActive(
        () =>
          requireBrowser()
            .overlay.render({ mode: "driving", bannerText, cursor })
            .catch(() => undefined),
        ERRAND_APPROVAL_BROWSER_TIMEOUT_MESSAGE,
      );
    }
  };

  /** Inbox evidence that the approved action was withheld. */
  const recordSuperseded = async (
    asked: Asked,
    originChanged: boolean,
    reasked: boolean,
    reason: "page_changed" | "inspection_unavailable" | "evidence_unavailable" | "cancelled" = "page_changed",
  ): Promise<void> => {
    try {
      await withTimeout(
        appendSuperseded(asked, originChanged, reasked, reason),
        ERRAND_APPROVAL_READ_TIMEOUT_MS,
        "Errand withheld-action evidence write timed out.",
      );
    } catch (error) {
      // Evidence only: the action is still not taken, and the errand carries on with its re-ask or give-up.
      // eslint-disable-next-line no-console -- bounded diagnostic; the approval record itself is already committed.
      console.warn("[goatcitadel] errand superseded evidence could not be recorded", {
        approvalId: asked.approvalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const recordCancelled = async (asked: Asked): Promise<"stopped"> => {
    await recordSuperseded(asked, false, false, "cancelled");
    return "stopped";
  };

  const appendSuperseded = async (
    asked: Asked,
    originChanged: boolean,
    reasked: boolean,
    reason: string,
  ): Promise<void> => {
    await storage.approvalEvents.append({
      approvalId: asked.approvalId,
      eventType: "superseded",
      actorId: "system:errand",
      payload: {
        reason,
        actedOn: false,
        originChanged,
        approvedOrigin: asked.origin,
        pageUrl: persistableUrl(requireBrowser().currentUrl()),
        reasked,
      },
    });
  };

  const createActionApproval = async (
    input: {
      category: string;
      body: string;
      peopleScreenshotPng: Buffer;
      pageUrl?: string;
      payload: Record<string, unknown>;
    },
    title: string,
  ): Promise<ApprovalRequest | undefined> => {
    const kind = browser ? ERRAND_APPROVAL_KIND : DESKTOP_ERRAND_APPROVAL_KIND;
    const toolName = browser ? ERRAND_TOOL_NAME : "desktop.errand";
    const page = input.pageUrl === undefined ? {} : { pageUrl: persistableUrl(input.pageUrl) };
    const screenshot = await waitWhileActive(
      () => uploadEvidence("errand-before.png", input.peopleScreenshotPng),
      "Errand approval evidence upload timed out.",
    );
    if (!screenshot || errandCancelled()) return undefined;
    const summary = `${title} — ${input.body}`;
    const expiresAt = new Date(deps.now() + ERRAND_APPROVAL_TTL_MS).toISOString();
    let createdId: string | undefined;
    let abandoned = false;
    const assertCreationActive = (): void => {
      if (abandoned || errandCancelled()) throw new Error("The errand stopped before approval creation.");
    };
    const onCreated: ApprovalCreateCommitHook = async (approval) => {
      assertCreationActive();
      await storage.chatInlineApprovals.upsert({
        approvalId: approval.approvalId,
        sessionId,
        turnId: deps.turnId,
        kind,
        toolName,
        status: "pending",
        reason: summary,
        riskLevel: "caution",
        expiresAt: approval.expiresAt,
        details: {
          category: input.category,
          title,
          body: input.body,
          ...page,
          screenshotAttachmentId: screenshot.attachmentId,
          toolRunId: deps.toolRunId,
        },
        createdAt: approval.createdAt,
      });
      assertCreationActive();
      createdId = approval.approvalId;
      return {
        finalize: () => {
          assertCreationActive();
          return undefined;
        },
      };
    };
    const creation = deps.approvals.createApproval(
      {
        kind,
        riskLevel: "caution",
        expiresAt,
        linkage: {
          sessionId,
          turnId: deps.turnId,
          ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
          ...(deps.runId ? { runId: deps.runId } : {}),
          ...(deps.durableRunId ? { durableRunId: deps.durableRunId } : {}),
          toolName,
          actionType: input.category,
          originSurface: "chat",
        },
        preview: {
          summary,
          ...(page.pageUrl === undefined ? {} : { url: page.pageUrl }),
          title,
          screenshotAttachmentId: screenshot.attachmentId,
          screenshotSha256: screenshot.sha256,
        },
        payload: {
          category: input.category,
          ...input.payload,
        },
      },
      onCreated,
    );
    approvalCreation = creation;
    let accepted = false;
    try {
      const approval = await waitWhileActive(() => creation, ERRAND_APPROVAL_CREATION_TIMEOUT_MESSAGE);
      if (!approval || errandCancelled()) return undefined;
      accepted = true;
      return approval;
    } finally {
      if (accepted) {
        approvalCreation = undefined;
      } else {
        abandoned = true;
        const immediate = createdId ? retireAbandonedApproval(createdId, false) : undefined;
        // The transactional create can become visible after the bounded wait has ended.
        void creation
          .then(
            (approval) => approval.approvalId,
            () => createdId,
          )
          .then(async (approvalId) => {
            if (approvalId && !(await immediate)) await retireAbandonedApproval(approvalId, true);
          })
          .finally(() => {
            approvalCreation = undefined;
          });
        await immediate;
      }
    }
  };

  const ask = async (input: ErrandApprovalInput, title: string): Promise<Asked | undefined> => {
    const origin = originOf(input.pageUrl);
    const navigationRevision = requireBrowser().navigationRevision();
    const approval = await createActionApproval(
      {
        ...input,
        payload: {
          targetText: input.target.text,
          targetRect: input.target.rect,
          pageOrigin: origin,
          ...(input.dragSource ? { dragSourceText: input.dragSource.text, dragSourceRect: input.dragSource.rect } : {}),
        },
      },
      title,
    );
    return approval && { approval, approvalId: approval.approvalId, input, origin, navigationRevision };
  };

  /**
   * Sends the approval beyond the window and Chat: a channel errand's "asked" stage at once, and every errand's
   * "waited" stage after ERRAND_ESCALATE_AFTER_MS. Returns the cancel for the timer; each re-ask is a new approval
   * with its own.
   */
  const scheduleEscalation = (approval: ApprovalRequest): (() => void) => {
    if (!escalate || !errandOrigin) {
      return () => undefined;
    }
    const send = (stage: ErrandEscalationStage): void => {
      // A synchronous throw from `escalate` lands in the same catch as a rejection.
      void Promise.resolve()
        .then(() => escalate(approval, errandOrigin, stage))
        .catch((error: unknown) => {
          // The approval still waits in the window and Chat; only the extra reach failed.
          // eslint-disable-next-line no-console -- bounded diagnostic; the approval record is unaffected.
          console.warn("[goatcitadel] errand approval could not be sent beyond the window and Chat", {
            approvalId: approval.approvalId,
            stage,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };
    if (errandOrigin.kind === "channel") {
      send("asked");
    }
    const timer = setTimeout(() => send("waited"), ERRAND_ESCALATE_AFTER_MS);
    // The timer never keeps the Gateway process alive on its own.
    timer.unref?.();
    return () => clearTimeout(timer);
  };

  /** True when the page still shows what the operator approved. */
  const remainsOnApprovedPage = (asked: Asked): boolean =>
    requireBrowser().navigationRevision() === asked.navigationRevision &&
    requireBrowser().currentUrl() === asked.input.pageUrl;

  const pageChange = (asked: Asked) => ({
    unchanged: false,
    originChanged: originOf(requireBrowser().currentUrl()) !== asked.origin,
  });

  const inspectApprovalTargets = async (input: ErrandApprovalInput, remainsCurrent: () => boolean) => {
    // A navigate approval binds its address and the page it leaves (checked by the caller), not anything on the page.
    if (input.navigateTo !== undefined) return { unchanged: true, target: null };
    const expectedTargets = [input.target, ...(input.dragSource ? [input.dragSource] : [])];
    // Read beneath the approval card: the card and its blocker cover the page until the driving banner is back. A
    // keyboard action lands on whatever has focus, so it re-reads focus, not the point: page script may have moved it.
    const targets: Array<ErrandTargetInfo | null> = [];
    let unchanged = true;
    // Each read temporarily hides the same overlay; finish restoring it before hiding it for the next target.
    for (const [index, expected] of expectedTargets.entries()) {
      const wantsFocus = index === 0 && input.targetsFocus === true;
      const target = await waitWhileActive(
        () =>
          wantsFocus
            ? requireBrowser().describeFocusedBeneathOverlay()
            : requireBrowser().describeTargetBeneathOverlay(expected.x, expected.y),
        ERRAND_APPROVAL_BROWSER_TIMEOUT_MESSAGE,
      ).catch(() => undefined);
      if (errandCancelled() || !remainsCurrent()) return undefined;
      // The approval-specific driver rejects inspection failures. Null means a completed inspection found nothing.
      if (target === undefined) return undefined;
      targets.push(target);
      unchanged = unchanged && sameTarget(expected, target, wantsFocus, wantsFocus && input.nothingFocused === true);
    }
    return {
      unchanged,
      target: targets[0] ?? null,
      ...(input.dragSource ? { dragSource: targets[1] ?? null } : {}),
    };
  };

  const pageUnchanged = async (asked: Asked) => {
    if (errandCancelled()) return undefined;
    const current = () => remainsOnApprovedPage(asked);
    if (!current()) return pageChange(asked);
    const inspection = await inspectApprovalTargets(asked.input, current);
    if (errandCancelled()) return undefined;
    if (!current()) return pageChange(asked);
    if (inspection) return { unchanged: inspection.unchanged, originChanged: false };
    return undefined;
  };

  let lastReason: string | undefined;
  let inFlight = false;

  const request = async (initial: ErrandApprovalInput): Promise<ErrandApprovalAnswer> => {
    if (inFlight || approvalCreation || pendingCleanupId) {
      throw new Error(ERRAND_APPROVAL_IN_FLIGHT_MESSAGE);
    }
    inFlight = true;
    try {
      return await requestOnce(initial);
    } finally {
      inFlight = false;
    }
  };

  const requestOnce = async (initial: ErrandApprovalInput): Promise<ErrandApprovalAnswer> => {
    lastReason = undefined;
    browserApproved = undefined;
    approvedNavigationRevision = undefined;
    let input = initial;
    let title = initial.title;
    let drivingBanner: Promise<string | null> | undefined;
    for (let reasks = 0; ; reasks += 1) {
      if (errandCancelled()) {
        return "stopped";
      }
      const asked = await ask(input, title);
      if (!asked) return "stopped";
      pendingId = asked.approvalId;
      const stopListening = listen(asked.approvalId);
      drivingBanner ??= readDrivingBanner();
      const card = showCard(drivingBanner, asked.approvalId, input, title);
      const stopEscalation = scheduleEscalation(asked.approval);
      let decided: ApprovalRequest | undefined;
      try {
        decided = await waitForDecision(asked.approvalId, undefined, async () => {
          await recordCancelled(asked);
        });
      } finally {
        pendingId = undefined;
        stopListening();
        stopEscalation();
        // A card not drawn yet must never land after the errand moved on.
        card.cancel();
      }
      if (!decided) {
        return "stopped";
      }
      const answer = answerFor(decided);
      if (answer !== "approved") {
        // Leave the overlay to the loop: it hides or ends it for a stopped, denied or expired errand.
        return answer;
      }
      const check = await pageUnchanged(asked);
      if (errandCancelled()) return recordCancelled(asked);
      if (!check) {
        await recordSuperseded(asked, false, false, "inspection_unavailable");
        lastReason = "GoatCitadel could not verify the approved browser target.";
        return "denied";
      }
      if (check.unchanged) {
        const restored = await restoreDriving(drivingBanner, card.shown, input).then(
          () => pageUnchanged(asked),
          () => undefined,
        );
        if (errandCancelled()) return recordCancelled(asked);
        if (!restored?.unchanged) {
          await recordSuperseded(
            asked,
            restored?.originChanged ?? false,
            false,
            restored ? "page_changed" : "inspection_unavailable",
          );
          lastReason = "GoatCitadel could not confirm the approved browser target after restoring the controls.";
          return "denied";
        }
        browserApproved = { approvalId: asked.approvalId };
        approvedNavigationRevision = asked.navigationRevision;
        return "approved";
      }
      const giveUp = reasks >= ERRAND_MAX_PAGE_CHANGED_REASKS;
      if (giveUp) {
        await recordSuperseded(asked, check.originChanged, false);
        lastReason = ERRAND_PAGE_KEPT_CHANGING_REASON;
        return "denied";
      }
      const pageUrl = requireBrowser().currentUrl();
      const captureRevision = requireBrowser().navigationRevision();
      const current = () =>
        requireBrowser().currentUrl() === pageUrl && requireBrowser().navigationRevision() === captureRevision;
      const replacement = await inspectApprovalTargets(input, current);
      // Like model screenshots, replacement evidence is captured with the superseded card hidden.
      const screenshot =
        replacement &&
        (await waitWhileActive(() => requireBrowser().captureForModel(), ERRAND_APPROVAL_BROWSER_TIMEOUT_MESSAGE).catch(
          () => undefined,
        ));
      if (errandCancelled()) return recordCancelled(asked);
      if (!replacement || !screenshot?.length || !current()) {
        await recordSuperseded(asked, check.originChanged, false, "evidence_unavailable");
        lastReason = "GoatCitadel could not capture fresh evidence for the changed page.";
        return "denied";
      }
      await recordSuperseded(asked, check.originChanged, true);
      if (!current()) {
        lastReason = ERRAND_PAGE_KEPT_CHANGING_REASON;
        return "denied";
      }
      input = {
        ...input,
        pageUrl,
        // A navigate keeps showing where it goes: origin and path only, as in its first title.
        body:
          input.navigateTo !== undefined
            ? `Review the current page before approving. This opens ${persistableUrl(input.navigateTo) || "a web address"}.`
            : "Review the current page and target before approving.",
        peopleScreenshotPng: screenshot,
        target: replacement.target ?? unknownTarget(input.target.x, input.target.y),
        // The replacement approval binds what has focus now: nothing, or the newly focused element.
        ...(input.targetsFocus ? { nothingFocused: replacement.target === null } : {}),
        ...(input.dragSource
          ? { dragSource: replacement.dragSource ?? unknownTarget(input.dragSource.x, input.dragSource.y) }
          : {}),
      };
      title = ERRAND_PAGE_CHANGED_TITLE;
    }
  };

  const requestDesktop = async (input: DesktopApprovalInput): Promise<ErrandApprovalAnswer> => {
    if (inFlight || approvalCreation || pendingCleanupId) throw new Error(ERRAND_APPROVAL_IN_FLIGHT_MESSAGE);
    if (signal.aborted) return "stopped";
    if (desktopApproved) throw new Error("The previous desktop dispatch receipt is still pending.");
    inFlight = true;
    try {
      const { title, reason, category, binding, peopleScreenshotPng, frame, app } = input;
      const approval = await createActionApproval(
        {
          category,
          body: reason,
          peopleScreenshotPng,
          payload: { binding, frame, app },
        },
        title,
      );
      if (!approval) return "stopped";
      pendingId = approval.approvalId;
      const stopListening = listen(pendingId);
      try {
        const decision = await waitForDecision(pendingId, input.isCurrent, async (withheld) => {
          desktopApproved = { approvalId: withheld.approvalId, frame };
          try {
            await recordDispatch("refused").catch((error: unknown) => {
              if (desktopApproved?.writing) throw error;
              return recordDispatch("refused");
            });
          } catch {
            // eslint-disable-next-line no-console -- keep the receipt available for a retry.
            console.warn("[goatcitadel] withheld desktop errand receipt could not be recorded", {
              approvalId: withheld.approvalId,
            });
          }
        });
        const answer = decision ? answerFor(decision) : "stopped";
        if (answer === "approved") desktopApproved = { approvalId: pendingId, frame };
        return answer;
      } finally {
        stopListening();
        pendingId = undefined;
      }
    } finally {
      inFlight = false;
    }
  };

  const withdrawPending = async (actorId: string): Promise<void> => {
    const approvalId = pendingId ?? pendingCleanupId;
    if (approvalId) {
      await withdrawAndClearCleanup(approvalId, actorId);
      wakeAll();
    }
  };

  const recordAfterScreenshot = async (png: Buffer): Promise<void> => {
    const approved = browserApproved;
    if (!approved) return;
    const writing = persistApprovalReceipt(approvalEvents, approved, async () => {
      const pageUrl = (approved.afterPageUrl ??= persistableUrl(requireBrowser().currentUrl()));
      const screenshot = await uploadAfterEvidence(png);
      return {
        approvalId: approved.approvalId,
        eventType: "errand_after_screenshot",
        actorId: "system:errand",
        payload: {
          screenshotAttachmentId: screenshot.attachmentId,
          screenshotSha256: screenshot.sha256,
          pageUrl,
        },
      };
    });
    await waitForReceipt(writing);
  };

  const buildDispatchReceipt = async (
    approved: DesktopApprovedAction,
    dispatch: DesktopDispatchOutcome,
    evidence?: DesktopEvidenceCapture,
  ): Promise<ApprovalEventInput> => {
    const before = approved.frame;
    const after = evidence?.frame;
    const sameLease =
      after &&
      before.frameId !== after.frameId &&
      before.monitorId === after.monitorId &&
      before.leaseEpoch === after.leaseEpoch &&
      before.dpi === after.dpi;
    const screenshot =
      dispatch === "sent" && evidence && sameLease
        ? await uploadAfterEvidence(evidence.png).catch(() => undefined)
        : undefined;
    return {
      approvalId: approved.approvalId,
      eventType: "errand_desktop_dispatch",
      actorId: "system:errand",
      payload: screenshot
        ? {
            dispatch,
            frame: after,
            screenshotAttachmentId: screenshot.attachmentId,
            screenshotSha256: screenshot.sha256,
          }
        : { dispatch, afterImage: dispatch === "refused" ? "not_applicable" : "missing" },
    };
  };

  const recordDispatch = async (dispatch: DesktopDispatchOutcome, evidence?: DesktopEvidenceCapture): Promise<void> => {
    const approved = desktopApproved;
    if (!approved) return;
    const writing = persistApprovalReceipt(approvalEvents, approved, () =>
      buildDispatchReceipt(approved, dispatch, evidence),
    ).then(() => {
      if (desktopApproved === approved) desktopApproved = undefined;
    });
    await waitForReceipt(writing);
  };

  const isPending = async (approvalId: string): Promise<boolean> =>
    await storage.approvals.get(approvalId).then(
      (approval) => approval.status === "pending",
      () => false,
    );

  return {
    request,
    requestDesktop,
    recordDispatch,
    withdrawPending,
    recordAfterScreenshot,
    isPending,
    pendingApprovalId: () => pendingId,
    approvedNavigationRevision: () => approvedNavigationRevision,
    get lastReason() {
      return lastReason;
    },
  };
}

/** Wires a gate into the errand loop's approval hooks. */
export function errandLoopApprovalHooks(
  gate: ErrandApprovalGate,
): Required<
  Pick<ErrandLoopDeps, "requestApproval" | "afterApprovedAction" | "lastDenialReason" | "approvedNavigationRevision">
> {
  return {
    requestApproval: (input) => gate.request(input),
    afterApprovedAction: (png) => gate.recordAfterScreenshot(png).catch(() => gate.recordAfterScreenshot(png)),
    lastDenialReason: () => gate.lastReason,
    approvedNavigationRevision: () => gate.approvedNavigationRevision(),
  };
}
