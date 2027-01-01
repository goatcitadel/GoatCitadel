import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RealtimeEvent } from "@goatcitadel/contracts";
import type { ErrandTargetInfo } from "@goatcitadel/policy-engine";
import { Storage, createSqliteAsyncStorage } from "@goatcitadel/storage";
import {
  createApproval,
  expirePendingApprovals,
  resolveApproval,
  withdrawApproval,
  type ApprovalLifecycleHost,
} from "../approval-lifecycle-service.js";
import { ApprovalRuntimeService } from "../approval-runtime-service.js";
import { assertChatTurnToolUseOpen } from "../chat-turn-control.js";
import { ERRAND_APPROVAL_TTL_MS } from "./errand-constants.js";
import type { ErrandApprovalInput } from "./errand-loop.js";
import {
  createDesktopErrandApprovalGate,
  createErrandApprovalGate,
  errandLoopApprovalHooks,
  ERRAND_APPROVAL_IN_FLIGHT_MESSAGE,
  ERRAND_APPROVAL_POLL_MS,
  ERRAND_APPROVAL_WITHDRAW_TIMEOUT_MS,
  ERRAND_MAX_PAGE_CHANGED_REASKS,
  ERRAND_PAGE_CHANGED_TITLE,
  ERRAND_PAGE_KEPT_CHANGING_REASON,
  type ErrandApprovalGateDeps,
} from "./errand-approval-gate.js";
import { MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS, warmSqliteSchemaTemplate } from "../migrated-snapshot.test-support.js";

beforeAll(warmSqliteSchemaTemplate, MIGRATED_SNAPSHOT_WARMUP_TIMEOUT_MS);

const BEFORE_PNG = Buffer.from("before-png");
const AFTER_PNG = Buffer.from("after-png");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// One migrated database for the file (migrations are slow); every test seeds its own Chat turn.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "gc-errand-gate-"));
let shared: Storage | undefined;
afterAll(() => {
  shared?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
let turnCounter = 0;

function target(partial: Partial<ErrandTargetInfo> = {}): ErrandTargetInfo {
  return {
    x: 100,
    y: 200,
    tagName: "BUTTON",
    role: "button",
    text: "Place order",
    isPasswordLike: false,
    isOneTimeCode: false,
    isOpaque: false,
    rect: { x: 80, y: 190, width: 40, height: 20 },
    ...partial,
  };
}

function approvalInput(partial: Partial<ErrandApprovalInput> = {}): ErrandApprovalInput {
  return {
    category: "purchase",
    title: 'Click "Place order"',
    body: "Buy the cart on shop.example",
    target: target(),
    pageUrl: "https://shop.example/checkout",
    peopleScreenshotPng: BEFORE_PNG,
    ...partial,
  } as ErrandApprovalInput;
}

function openStorage() {
  shared ??= new Storage({
    dbPath: path.join(root, "test.sqlite"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  const db = shared;
  turnCounter += 1;
  const SESSION_ID = `session-errand-${turnCounter}`;
  const TURN_ID = `turn-errand-${turnCounter}`;
  const now = new Date().toISOString();
  db.chatMessages.upsert({
    messageId: `user-${TURN_ID}`,
    sessionId: SESSION_ID,
    role: "user",
    actorType: "user",
    actorId: "operator",
    sourceAuthority: "operator",
    content: "buy it",
    timestamp: now,
  });
  const run = db.durableRuns.createRun({
    workflowKey: "chat.turn.execute",
    status: "waiting",
    payload: { sessionId: SESSION_ID, turnId: TURN_ID },
  });
  db.chatTurnTraces.create({
    turnId: TURN_ID,
    sessionId: SESSION_ID,
    userMessageId: `user-${TURN_ID}`,
    status: "waiting_for_tool",
    mode: "chat",
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "standard",
    startedAt: now,
    durable: { runId: run.runId, status: "waiting" },
  });
  return { db, SESSION_ID, TURN_ID };
}

function createHost(db: Storage) {
  const storage = createSqliteAsyncStorage(db);
  const host = {
    storage,
    policyEngine: {
      listGrants: vi.fn(() => []),
      lockActiveGrantsForReplacement: vi.fn(() => []),
      describeOutsideRootWriteApproval: vi.fn(async () => undefined),
      mintOutsideRootWriteGrant: vi.fn(),
      createGrant: vi.fn(),
      revokeGrant: vi.fn(),
      executeApprovedAction: vi.fn(),
    },
    hooksService: {
      runInlineHooks: vi.fn(async () => ({ blockedBy: undefined, patch: undefined })),
      enqueueAfterHooks: vi.fn(),
    },
    approvalWaitRunService: {
      buildApprovalLinkage: vi.fn((linkage?: Record<string, unknown>) => linkage),
      reserveApprovalWaitRun: vi.fn((approval: unknown) => approval),
      primeApprovalLifecycle: vi.fn((approvalId: string) => storage.approvals.get(approvalId)),
    },
    shellExplainerPolicy: { enabled: false, elevateOnDanger: "danger" as const, autoRejectOnDanger: false },
    publishRealtime: vi.fn(async () => undefined),
    resolveApproval: vi.fn(),
    resolveDeviceAccessApproval: vi.fn(),
    executeCodeModePendingApproval: vi.fn(),
    resolveApprovalHookWorkspaceId: vi.fn(async () => "workspace-1"),
    scheduleApprovalExplanation: vi.fn(),
    findProactiveDurableRunIdsForApproval: vi.fn(async () => []),
    wakeDurableRun: vi.fn(),
    enqueueApprovalObservabilityEffects: vi.fn(async () => []),
    enqueueApprovalWaitMaterialization: vi.fn(async () => undefined),
    enqueueApprovalResolutionEffects: vi.fn(async () => []),
    requestApprovalEffectProcessing: vi.fn(),
    awaitApprovalResolutionEffects: vi.fn(async () => []),
  };
  return host as unknown as ApprovalLifecycleHost;
}

function createFakeBrowser(url = "https://shop.example/checkout") {
  const state = {
    url,
    revision: 0,
    target: target() as ErrandTargetInfo | null,
    focused: null as ErrandTargetInfo | null,
  };
  const browser = {
    currentUrl: vi.fn(() => state.url),
    navigationRevision: () => state.revision,
    describeTargetBeneathOverlay: vi.fn(async (_x: number, _y: number) => state.target),
    describeFocusedBeneathOverlay: vi.fn(async () => state.focused),
    captureForModel: vi.fn(async () => AFTER_PNG),
    overlay: {
      render: vi.fn(async () => undefined),
      snapshot: vi.fn(async () => ({
        connected: true,
        displayed: true,
        mode: "driving" as const,
        bannerText: "GoatCitadel is working",
        notice: null,
        cursor: null,
        controls: {},
      })),
      onEvent: vi.fn(() => () => undefined),
      withAutomationInput: vi.fn(async <T>(dispatch: () => Promise<T>) => dispatch()),
    },
  };
  return { browser, state };
}

function setup(
  options: {
    now?: () => number;
    failSupersededAppend?: boolean;
    failDecisionRead?: () => boolean;
    beforeDecisionRead?: () => Promise<void>;
    beforeReceiptAppend?: () => void | Promise<void>;
    afterReceiptAppend?: () => void;
  } = {},
) {
  const { db, SESSION_ID, TURN_ID } = openStorage();
  const host = createHost(db);
  const runtime = new ApprovalRuntimeService(host as never);
  const fake = createFakeBrowser();
  const realtimeListeners = new Set<(event: RealtimeEvent) => void>();
  let uploads = 0;
  const attachments = {
    upload: vi.fn(async (input: { bytes: Buffer }) => {
      uploads += 1;
      return {
        attachmentId: `attachment-${uploads}`,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
      };
    }),
  };
  const controller = new AbortController();
  const nowMs = Date.now();
  const deps: ErrandApprovalGateDeps = {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    toolRunId: "tool-run-1",
    browser: fake.browser as unknown as ErrandApprovalGateDeps["browser"],
    approvals: runtime,
    storage:
      options.failSupersededAppend ||
      options.failDecisionRead ||
      options.beforeDecisionRead ||
      options.beforeReceiptAppend ||
      options.afterReceiptAppend
        ? ({
            approvals: {
              get: async (approvalId: string) => {
                if (options.failDecisionRead?.()) throw new Error("decision read failed");
                if (options.beforeDecisionRead) await options.beforeDecisionRead();
                return host.storage.approvals.get(approvalId);
              },
            },
            chatInlineApprovals: host.storage.chatInlineApprovals,
            approvalEvents: {
              append: async (event: Parameters<typeof host.storage.approvalEvents.append>[0]) => {
                if (event.eventType === "superseded" && options.failSupersededAppend) throw new Error("disk full");
                const receipt =
                  event.eventType === "errand_desktop_dispatch" || event.eventType === "errand_after_screenshot";
                if (receipt && options.beforeReceiptAppend) await options.beforeReceiptAppend();
                const saved = await host.storage.approvalEvents.append(event);
                if (receipt) options.afterReceiptAppend?.();
                return saved;
              },
              listByApprovalId: (approvalId: string) => host.storage.approvalEvents.listByApprovalId(approvalId),
            },
          } as unknown as ErrandApprovalGateDeps["storage"])
        : host.storage,
    attachments,
    realtime: {
      subscribeRealtime: (listener) => {
        realtimeListeners.add(listener);
        return () => realtimeListeners.delete(listener);
      },
    },
    signal: controller.signal,
    now: options.now ?? (() => nowMs),
  };
  const gate = createErrandApprovalGate(deps);
  cleanups.push(() => controller.abort());
  const pendingIds = async (): Promise<string[]> =>
    (await host.storage.approvals.listPendingBySession(SESSION_ID, undefined, 200, { includeExpired: true })).map(
      (approval) => approval.approvalId,
    );
  const waitForPending = async (count = 1): Promise<string> => {
    await vi.waitFor(
      async () => {
        expect((await pendingIds()).length).toBeGreaterThanOrEqual(count);
      },
      { timeout: 5_000, interval: 20 },
    );
    const ids = await pendingIds();
    return ids[ids.length - 1]!;
  };
  return {
    db,
    host,
    runtime,
    fake,
    attachments,
    controller,
    deps,
    gate,
    nowMs,
    waitForPending,
    realtimeListeners,
    SESSION_ID,
    TURN_ID,
  };
}

describe("errand approval gate", () => {
  it("stops while the approval evidence upload stalls without creating an approval", async () => {
    const { attachments, controller, db, gate, SESSION_ID } = setup();
    const started = Promise.withResolvers<void>();
    attachments.upload.mockImplementationOnce(() => {
      started.resolve();
      return new Promise<never>(() => undefined);
    });
    const answer = gate.request(approvalInput());
    await started.promise;
    controller.abort();
    await expect(answer).resolves.toBe("stopped");
    expect(db.approvals.listPendingBySession(SESSION_ID)).toHaveLength(0);
  });

  it("withdraws a committed approval while its creation response is still in flight", async () => {
    const { controller, db, deps, gate, waitForPending } = setup();
    const release = Promise.withResolvers<void>();
    const create = deps.approvals.createApproval.bind(deps.approvals);
    vi.spyOn(deps.approvals, "createApproval").mockImplementationOnce(async (input, onCreated) => {
      const approval = await create(input, onCreated);
      await release.promise;
      return approval;
    });
    try {
      const answer = gate.request(approvalInput());
      const id = await waitForPending();
      controller.abort();
      await expect(answer).resolves.toBe("stopped");
      expect(db.approvals.get(id).status).toBe("rejected");
    } finally {
      release.resolve();
    }
  });

  it.each(["browser", "desktop"] as const)(
    "retains a committed %s approval when its decision read and withdrawal fail",
    async (surface) => {
      let failRead = false;
      const { deps, db, gate, waitForPending } = setup({ failDecisionRead: () => failRead });
      const desktop = surface === "desktop" ? createDesktopErrandApprovalGate(deps) : undefined;
      const answer = desktop
        ? desktop.request({
            category: "delete",
            title: "Discard draft",
            reason: "Close without saving",
            binding: "native-binding",
            app: "notepad",
            peopleScreenshotPng: BEFORE_PNG,
            frame: { frameId: "old", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 },
            action: { type: "click", x: 5, y: 5, button: "left" },
          })
        : gate.request(approvalInput());
      const id = await waitForPending();
      const withdraw = vi.spyOn(deps.approvals, "withdrawApproval");
      const failure = expect(answer).rejects.toThrow("decision read failed");
      if (desktop) {
        const started = new Promise<void>((resolve) => {
          withdraw.mockImplementationOnce(() => {
            resolve();
            return new Promise<void>(() => undefined);
          });
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          failRead = true;
          await vi.advanceTimersByTimeAsync(ERRAND_APPROVAL_POLL_MS);
          await started;
          await vi.advanceTimersByTimeAsync(ERRAND_APPROVAL_WITHDRAW_TIMEOUT_MS);
          await failure;
        } finally {
          vi.useRealTimers();
        }
      } else {
        withdraw.mockRejectedValueOnce(new Error("storage offline"));
        failRead = true;
        await failure;
      }
      expect(db.approvals.get(id).status).toBe("pending");
      expect(gate.pendingApprovalId()).toBeUndefined();
      await (desktop ?? gate).withdrawPending("operator:retry");
      expect(withdraw).toHaveBeenNthCalledWith(2, id, "operator:retry");
      expect(db.approvals.get(id).status).toBe("rejected");
    },
  );

  it("withdraws a desktop approval when its native frame becomes stale", async () => {
    const { deps, db, waitForPending, host } = setup();
    const gate = createDesktopErrandApprovalGate(deps);
    const isCurrent = vi.fn(async () => true);
    const answer = gate.request({
      category: "delete",
      title: "Discard draft",
      reason: "Close without saving",
      binding: "native-binding",
      peopleScreenshotPng: BEFORE_PNG,
      app: "notepad",
      frame: { frameId: "old", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 },
      isCurrent,
      action: { type: "click", x: 5, y: 5, button: "left" },
    });
    const approvalId = await waitForPending();
    isCurrent.mockResolvedValue(false);
    await expect(answer).resolves.toBe("stopped");
    expect(db.approvalEvents.listByApprovalId(approvalId)).toContainEqual(
      expect.objectContaining({ eventType: "resolved", payload: expect.objectContaining({ outcome: "withdrawn" }) }),
    );
    expect(host.policyEngine.executeApprovedAction).not.toHaveBeenCalled();
  }, 20_000);

  it.each(["cancellation", "stale frame"])(
    "records withheld desktop input when approval wins the %s race",
    async (reason) => {
      const { deps, host, controller, waitForPending } = setup();
      const gate = createDesktopErrandApprovalGate(deps);
      const withdraw = deps.approvals.withdrawApproval.bind(deps.approvals);
      let currentFrame = true;
      vi.spyOn(deps.approvals, "withdrawApproval").mockImplementationOnce(async (id, actor) => {
        await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
        await withdraw(id, actor);
      });
      const answer = gate.request({
        category: "delete",
        title: "Discard draft",
        reason: "Close without saving",
        binding: "native-binding",
        peopleScreenshotPng: BEFORE_PNG,
        frame: { frameId: "old", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 },
        app: "notepad",
        isCurrent: async () => currentFrame,
        action: { type: "click", x: 5, y: 5, button: "left" },
      });
      const id = await waitForPending();
      if (reason === "cancellation") controller.abort();
      else currentFrame = false;
      await expect(answer).resolves.toBe("stopped");
      await gate.recordDispatch("refused");
      const events = await host.storage.approvalEvents.listByApprovalId(id);
      expect(events.filter(({ eventType }) => eventType === "errand_desktop_dispatch")).toEqual([
        expect.objectContaining({ payload: { dispatch: "refused", afterImage: "not_applicable" } }),
      ]);
    },
    20_000,
  );

  it.each(["stale frame", "cancelled"] as const)(
    "withholds an already approved desktop action when %s",
    async (reason) => {
      const { deps, host, db, controller, waitForPending } = setup();
      const gate = createDesktopErrandApprovalGate(deps);
      const requestState: { id?: string } = {};
      const answer = gate.request({
        category: "delete",
        title: "Discard draft",
        reason: "Close without saving",
        binding: "native-binding",
        peopleScreenshotPng: BEFORE_PNG,
        frame: { frameId: "old", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 },
        app: "notepad",
        isCurrent: async () => {
          if (!requestState.id || db.approvals.get(requestState.id).status !== "approved") return true;
          if (reason === "cancelled") controller.abort();
          return reason === "cancelled";
        },
        action: { type: "click", x: 5, y: 5, button: "left" },
      });
      const id = await waitForPending();
      requestState.id = id;
      await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("stopped");
      expect(db.approvalEvents.listByApprovalId(id)).toContainEqual(
        expect.objectContaining({
          eventType: "errand_desktop_dispatch",
          payload: { dispatch: "refused", afterImage: "not_applicable" },
        }),
      );
    },
  );

  it.each([false, true])(
    "retries a desktop receipt without duplicating evidence (first append committed: %s)",
    async (committed) => {
      let attempts = 0;
      const { deps, host, db, attachments, waitForPending } = setup({
        beforeReceiptAppend: () => {
          attempts += 1;
          if (!committed && attempts === 1) throw new Error("temporary append failure");
        },
        afterReceiptAppend: () => {
          if (committed && attempts === 1) throw new Error("response lost after append");
        },
      });
      const gate = createDesktopErrandApprovalGate(deps);
      const frame = { frameId: "before", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 };
      const answer = gate.request({
        category: "delete",
        title: "Discard draft",
        reason: "Close without saving",
        binding: "native-binding",
        peopleScreenshotPng: BEFORE_PNG,
        frame,
        app: "notepad",
        action: { type: "click", x: 5, y: 5, button: "left" },
      });
      const id = await waitForPending();
      await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("approved");
      const results = await Promise.allSettled([
        gate.recordDispatch("sent", { frame: { ...frame, frameId: "after" }, png: AFTER_PNG }),
        gate.recordDispatch("unknown"),
      ]);
      expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
      expect(attempts).toBe(1);
      await gate.recordDispatch("unknown");
      expect(attempts).toBe(committed ? 1 : 2);
      expect(attachments.upload).toHaveBeenCalledTimes(2);
      expect(
        db.approvalEvents.listByApprovalId(id).filter(({ eventType }) => eventType === "errand_desktop_dispatch"),
      ).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ dispatch: "sent", screenshotAttachmentId: "attachment-2" }),
        }),
      ]);
    },
  );

  it("stops while a withheld desktop receipt stalls and keeps the refused receipt for retry", async () => {
    const firstAppend = Promise.withResolvers<void>();
    let attempts = 0;
    const { controller, db, deps, host, waitForPending } = setup({
      beforeReceiptAppend: () => {
        attempts += 1;
        return attempts === 1 ? firstAppend.promise : undefined;
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const gate = createDesktopErrandApprovalGate(deps);
      const requestState: { id?: string } = {};
      const answer = gate.request({
        category: "delete",
        title: "Discard draft",
        reason: "Close without saving",
        binding: "native-binding",
        peopleScreenshotPng: BEFORE_PNG,
        frame: { frameId: "before", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 },
        app: "notepad",
        action: { type: "click", x: 5, y: 5, button: "left" },
        isCurrent: async () => {
          if (requestState.id && db.approvals.get(requestState.id).status === "approved") controller.abort();
          return true;
        },
      });
      const approvedId = await waitForPending();
      requestState.id = approvedId;
      await resolveApproval(host, approvedId, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("stopped");
      expect(attempts).toBe(1);
      const waiting = gate.recordDispatch("unknown");
      firstAppend.reject(new Error("late storage failure"));
      await expect(waiting).rejects.toThrow("late storage failure");
      await gate.recordDispatch("unknown");
      const receipts = db.approvalEvents
        .listByApprovalId(approvedId)
        .filter(({ eventType }) => eventType === "errand_desktop_dispatch");
      expect(receipts.map(({ payload }) => payload)).toEqual([{ dispatch: "refused", afterImage: "not_applicable" }]);
    } finally {
      firstAppend.resolve();
      warn.mockRestore();
    }
  }, 12_000);

  it("stores scoped desktop approval and separate before/after evidence without replaying the action", async () => {
    const { deps, host, db, waitForPending, SESSION_ID, TURN_ID } = setup();
    const gate = createDesktopErrandApprovalGate(deps);
    const before = { frameId: "frame-before", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 };
    const after = { ...before, frameId: "frame-after" };
    const answer = gate.request({
      category: "delete",
      title: "Discard draft",
      reason: "Close without saving",
      binding: "native-binding",
      peopleScreenshotPng: BEFORE_PNG,
      frame: before,
      app: "notepad",
      action: { type: "click", x: 5, y: 5, button: "left" },
    });
    const approvalId = await waitForPending();
    const approval = db.approvals.get(approvalId);
    expect(approval).toMatchObject({
      kind: "desktop.errand.action",
      payload: { category: "delete", binding: "native-binding", frame: before, app: "notepad" },
      preview: { screenshotSha256: createHash("sha256").update(BEFORE_PNG).digest("hex") },
      linkage: { sessionId: SESSION_ID, turnId: TURN_ID, toolName: "desktop.errand" },
    });
    expect(approval.preview).not.toHaveProperty("url");
    expect(approval.payload).not.toHaveProperty("action");
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    expect(host.policyEngine.executeApprovedAction).not.toHaveBeenCalled();
    await gate.recordDispatch("sent", { frame: after, png: AFTER_PNG });
    expect(await host.storage.approvalEvents.listByApprovalId(approvalId)).toContainEqual(
      expect.objectContaining({
        eventType: "errand_desktop_dispatch",
        payload: {
          screenshotAttachmentId: "attachment-2",
          screenshotSha256: createHash("sha256").update(AFTER_PNG).digest("hex"),
          frame: after,
          dispatch: "sent",
        },
      }),
    );
  }, 20_000);

  it.each([
    ["sent", "missing", "stale frame"],
    ["unknown", "missing", "stale frame"],
    ["refused", "not_applicable", "stale frame"],
    ["sent", "missing", "stalled upload"],
  ] as const)(
    "records %s with after image %s when evidence has a %s",
    async (dispatch, afterImage, failure) => {
      const { deps, host, waitForPending, attachments } = setup();
      const gate = createDesktopErrandApprovalGate(deps);
      const frame = { frameId: "original", monitorId: "monitor-one", leaseEpoch: 7, dpi: 144 };
      const answer = gate.request({
        category: "delete",
        title: "Discard draft",
        reason: "Close without saving",
        binding: "native-binding",
        app: "notepad",
        frame,
        peopleScreenshotPng: BEFORE_PNG,
        action: { type: "click", x: 5, y: 5, button: "left" },
      });
      const approvalId = await waitForPending();
      await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("approved");
      const uploadStalls = failure === "stalled upload";
      if (uploadStalls) attachments.upload.mockImplementationOnce(() => new Promise<never>(() => undefined));
      const afterFrame = { ...frame, frameId: "new", leaseEpoch: uploadStalls ? frame.leaseEpoch : 8 };
      await gate.recordDispatch(dispatch, { frame: afterFrame, png: AFTER_PNG });
      await gate.recordDispatch("sent", { frame: { ...frame, frameId: "new" }, png: AFTER_PNG });
      const events = await host.storage.approvalEvents.listByApprovalId(approvalId);
      expect(events.filter(({ eventType }) => eventType === "errand_desktop_dispatch")).toEqual([
        expect.objectContaining({ payload: { dispatch, afterImage } }),
      ]);
      expect(attachments.upload).toHaveBeenCalledTimes(uploadStalls ? 2 : 1);
    },
    20_000,
  );

  it("creates a caution approval with the screenshot attachment", async () => {
    const { db, gate, nowMs, waitForPending, attachments, controller, SESSION_ID, TURN_ID } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    const approval = db.approvals.get(approvalId);
    expect(approval.kind).toBe("browser.errand.action");
    expect(approval.riskLevel).toBe("caution");
    expect(approval.preview.screenshotAttachmentId).toBe("attachment-1");
    expect(approval.preview.screenshotSha256).toBe(createHash("sha256").update(BEFORE_PNG).digest("hex"));
    expect(approval.preview.summary).toBe('Click "Place order" — Buy the cart on shop.example');
    expect(approval.payload).toMatchObject({
      category: "purchase",
      targetText: "Place order",
      pageOrigin: "https://shop.example",
    });
    expect(approval.linkage).toMatchObject({
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      toolName: "browser.errand",
      actionType: "purchase",
      originSurface: "chat",
    });
    expect(Date.parse(approval.expiresAt!)).toBe(nowMs + ERRAND_APPROVAL_TTL_MS);
    expect(attachments.upload).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID, mimeType: "image/png", bytes: BEFORE_PNG, analysis: "skip" }),
    );
    const inline = db.chatInlineApprovals.listByTurn(TURN_ID);
    expect(inline).toHaveLength(1);
    expect(inline[0]).toMatchObject({ approvalId, sessionId: SESSION_ID, status: "pending", riskLevel: "caution" });
    controller.abort();
    await expect(answer).resolves.toBe("stopped");
  });

  it("resolves approved when approved through the generic resolve", async () => {
    const { host, gate, waitForPending } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("wakes on the realtime hint before the poll", async () => {
    const { host, gate, waitForPending, realtimeListeners } = setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const answer = gate.request(approvalInput());
      const approvalId = await waitForPending();
      await vi.advanceTimersByTimeAsync(0);
      expect(timers).toHaveBeenCalledWith(expect.any(Function), ERRAND_APPROVAL_POLL_MS);
      await resolveApproval(host, approvalId, { decision: "reject", resolvedBy: "operator" });
      for (const listener of realtimeListeners) {
        listener({
          eventId: "event-1",
          sequence: 1,
          eventType: "approval_resolved",
          source: "approvals",
          timestamp: new Date().toISOString(),
          payload: { approvalId },
        });
      }
      await expect(answer).resolves.toBe("denied");
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  });

  it("restores the driving banner after the Chat decision", async () => {
    const { db, host, fake, gate, waitForPending } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    await vi.waitFor(() =>
      expect(fake.browser.overlay.render).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "approval", requestId: approvalId, title: 'Click "Place order"' }),
        expect.any(AbortSignal),
      ),
    );
    expect(db.approvals.get(approvalId).status).toBe("pending");
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    expect(db.approvals.get(approvalId).resolvedBy).toBe("operator");
    // Restored before `request` returned, so the loop acts under the driving banner.
    expect(fake.browser.overlay.render).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "driving", bannerText: "GoatCitadel is working" }),
    );
  });

  it("withholds input if the approved target identity changes while restoring the driving overlay", async () => {
    const { db, host, fake, gate, waitForPending } = setup();
    const approved = target({ backendNodeId: 41 });
    fake.state.target = approved;
    fake.browser.overlay.render.mockImplementation(async (...args: unknown[]) => {
      const [state] = args as [{ mode?: string } | undefined];
      if (state?.mode === "driving") fake.state.target = { ...approved, backendNodeId: 42 };
      return undefined;
    });
    const answer = gate.request(approvalInput({ target: approved }));
    const id = await waitForPending();
    await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("denied");
    expect(gate.approvedNavigationRevision()).toBeUndefined();
    expect(db.approvalEvents.listByApprovalId(id)).toContainEqual(
      expect.objectContaining({
        eventType: "superseded",
        payload: expect.objectContaining({ actedOn: false, reasked: false }),
      }),
    );
  });

  it.each(["inspection", "restoration", "replacement capture"] as const)(
    "withholds an approved browser action cancelled during stalled %s",
    async (stage) => {
      const { controller, db, fake, gate, host, waitForPending } = setup();
      const abortAndStall = () => {
        controller.abort();
        return new Promise<never>(() => undefined);
      };
      if (stage === "inspection") {
        fake.browser.describeTargetBeneathOverlay.mockImplementationOnce(abortAndStall);
      } else if (stage === "restoration") {
        fake.browser.overlay.render.mockImplementation(async (...args: unknown[]) => {
          const [state] = args as [{ mode?: string } | undefined];
          return state?.mode === "driving" ? abortAndStall() : undefined;
        });
      } else {
        fake.state.target = target({ text: "Review total" });
        fake.browser.captureForModel.mockImplementationOnce(abortAndStall);
      }
      const answer = gate.request(approvalInput());
      const id = await waitForPending();
      await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("stopped");
      expect(gate.approvedNavigationRevision()).toBeUndefined();
      expect(db.approvalEvents.listByApprovalId(id)).toContainEqual(
        expect.objectContaining({
          eventType: "superseded",
          payload: expect.objectContaining({ reason: "cancelled", actedOn: false, reasked: false }),
        }),
      );
    },
  );

  it("still works in Chat when the window card cannot be drawn", async () => {
    const { host, fake, gate, waitForPending } = setup();
    fake.browser.overlay.render.mockRejectedValue(new Error("overlay timed out"));
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("asks again when the page origin changed after approval", async () => {
    const { db, host, fake, gate, waitForPending, SESSION_ID } = setup();
    const answer = gate.request(approvalInput());
    const first = await waitForPending();
    fake.state.url = "https://evil.example/checkout";
    fake.state.revision += 1;
    fake.state.target = target({ text: "Confirm order", backendNodeId: 41 });
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending.map((item) => item.approvalId)).not.toContain(first);
        expect(pending).toHaveLength(1);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID))[0]!;
    expect(second.preview.title).toBe(ERRAND_PAGE_CHANGED_TITLE);
    expect(second.payload.pageOrigin).toBe("https://evil.example");
    expect(second.payload.targetText).toBe("Confirm order");
    expect(second.preview.screenshotSha256).toBe(createHash("sha256").update(AFTER_PNG).digest("hex"));
    await resolveApproval(host, second.approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    expect(gate.approvedNavigationRevision()).toBe(fake.state.revision);
    expect(db.approvals.get(first).status).toBe("approved");
    const superseded = db.approvalEvents.listByApprovalId(first).filter((event) => event.eventType === "superseded");
    expect(superseded).toHaveLength(1);
    expect(superseded[0]!.payload).toMatchObject({
      reason: "page_changed",
      actedOn: false,
      originChanged: true,
      approvedOrigin: "https://shop.example",
      reasked: true,
    });
    expect(
      db.approvalEvents.listByApprovalId(second.approvalId).some((event) => event.eventType === "superseded"),
    ).toBe(false);
    expect(gate.lastReason).toBeUndefined();
  });

  it.each(["inspection_unavailable", "evidence_unavailable"] as const)(
    "withholds the browser action when the approval cannot be reverified: %s",
    async (reason) => {
      const { db, host, fake, gate, waitForPending, SESSION_ID, attachments } = setup();
      const answer = gate.request(
        approvalInput({
          target: target({ role: "", text: "", backendNodeId: undefined }),
        }),
      );
      const approvalId = await waitForPending();
      if (reason === "inspection_unavailable") {
        fake.browser.describeTargetBeneathOverlay.mockRejectedValueOnce(new Error("inspection failed"));
      } else {
        fake.state.url = "https://other.example/checkout";
        fake.browser.captureForModel.mockRejectedValueOnce(new Error("capture failed"));
      }
      await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("denied");
      expect(await host.storage.approvals.listPendingBySession(SESSION_ID)).toHaveLength(0);
      expect(attachments.upload).toHaveBeenCalledTimes(1);
      expect(db.approvalEvents.listByApprovalId(approvalId)).toContainEqual(
        expect.objectContaining({
          eventType: "superseded",
          payload: expect.objectContaining({ reason, reasked: false, actedOn: false }),
        }),
      );
    },
  );

  it.each([false, true])(
    "requires fresh approval when the page navigates during inspection (cross-origin: %s)",
    async (crossOrigin) => {
      const { db, host, fake, gate, waitForPending, SESSION_ID } = setup();
      const answer = gate.request(approvalInput());
      const first = await waitForPending();
      fake.browser.describeTargetBeneathOverlay.mockImplementationOnce(async () => {
        if (crossOrigin) fake.state.url = "https://other.example/checkout";
        fake.state.revision += 1;
        return fake.state.target;
      });
      await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
      await vi.waitFor(async () => {
        expect(await host.storage.approvals.listPendingBySession(SESSION_ID)).toHaveLength(1);
      });
      const [second] = await host.storage.approvals.listPendingBySession(SESSION_ID);
      expect(second?.approvalId).not.toBe(first);
      expect(db.approvalEvents.listByApprovalId(first)).toContainEqual(
        expect.objectContaining({
          eventType: "superseded",
          payload: expect.objectContaining({ originChanged: crossOrigin, reasked: true, actedOn: false }),
        }),
      );
      await resolveApproval(host, second!.approvalId, { decision: "reject", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("denied");
    },
  );

  it("still re-asks when the superseded evidence cannot be recorded", async () => {
    const { db, host, fake, gate, waitForPending, SESSION_ID } = setup({ failSupersededAppend: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = gate.request(approvalInput());
      const first = await waitForPending();
      fake.state.url = "https://other.example/checkout";
      await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
      let second = "";
      await vi.waitFor(
        async () => {
          const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
          expect(pending).toHaveLength(1);
          second = pending[0]!.approvalId;
          expect(second).not.toBe(first);
        },
        { timeout: 5_000, interval: 20 },
      );
      await resolveApproval(host, second, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("approved");
      expect(db.approvals.get(first).status).toBe("approved");
      expect(warn).toHaveBeenCalledWith(
        "[goatcitadel] errand superseded evidence could not be recorded",
        expect.objectContaining({ approvalId: first, error: "disk full" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("is single-flight: a concurrent second request fails fast", async () => {
    const { gate, controller, waitForPending } = setup();
    const first = gate.request(approvalInput());
    await expect(gate.request(approvalInput())).rejects.toThrow(ERRAND_APPROVAL_IN_FLIGHT_MESSAGE);
    await waitForPending();
    controller.abort();
    await expect(first).resolves.toBe("stopped");
  });

  it("gives up after the page keeps changing through every re-ask", async () => {
    const { db, host, fake, gate, SESSION_ID } = setup();
    const answer = gate.request(approvalInput());
    const decided = new Set<string>();
    for (let round = 0; round <= ERRAND_MAX_PAGE_CHANGED_REASKS; round += 1) {
      let approvalId = "";
      await vi.waitFor(
        async () => {
          const pending = (await host.storage.approvals.listPendingBySession(SESSION_ID)).filter(
            (item) => !decided.has(item.approvalId),
          );
          expect(pending).toHaveLength(1);
          approvalId = pending[0]!.approvalId;
        },
        { timeout: 5_000, interval: 20 },
      );
      decided.add(approvalId);
      fake.state.url = `https://shop-${round}.example/checkout`;
      await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    }
    await expect(answer).resolves.toBe("denied");
    expect(gate.lastReason).toBe(ERRAND_PAGE_KEPT_CHANGING_REASON);
    expect(errandLoopApprovalHooks(gate).lastDenialReason()).toBe(ERRAND_PAGE_KEPT_CHANGING_REASON);
    expect(decided.size).toBe(ERRAND_MAX_PAGE_CHANGED_REASKS + 1);
    const reasked = [...decided].map(
      (id) => db.approvalEvents.listByApprovalId(id).find((event) => event.eventType === "superseded")?.payload.reasked,
    );
    expect(reasked).toEqual([true, true, true, false]);
    expect(db.approvals.listPendingBySession(SESSION_ID)).toHaveLength(0);
    // The next request starts with no stale reason.
    const next = gate.request(approvalInput({ pageUrl: fake.state.url }));
    await vi.waitFor(async () => expect(await host.storage.approvals.listPendingBySession(SESSION_ID)).toHaveLength(1));
    expect(gate.lastReason).toBeUndefined();
    const nextId = (await host.storage.approvals.listPendingBySession(SESSION_ID))[0]!.approvalId;
    await resolveApproval(host, nextId, { decision: "approve", resolvedBy: "operator" });
    await expect(next).resolves.toBe("approved");
  });

  for (const ending of ["denied", "stopped"] as const) {
    it(`does not put the driving banner back after a ${ending} answer`, async () => {
      const { host, fake, gate, controller, waitForPending } = setup();
      const answer = gate.request(approvalInput());
      const approvalId = await waitForPending();
      await vi.waitFor(() =>
        expect(fake.browser.overlay.render).toHaveBeenCalledWith(
          expect.objectContaining({ mode: "approval" }),
          expect.any(AbortSignal),
        ),
      );
      if (ending === "denied") {
        await resolveApproval(host, approvalId, { decision: "reject", resolvedBy: "operator" });
      } else {
        controller.abort();
      }
      await expect(answer).resolves.toBe(ending);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fake.browser.overlay.render).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "driving" }));
    });
  }

  it("never draws a card that was still waiting when the errand stopped", async () => {
    const { fake, gate, controller, waitForPending } = setup();
    let releaseSnapshot!: () => void;
    fake.browser.overlay.snapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSnapshot = () =>
            resolve({
              connected: true,
              displayed: true,
              mode: "driving",
              bannerText: "GoatCitadel is working",
              notice: null,
              cursor: null,
              controls: {},
            });
        }),
    );
    const answer = gate.request(approvalInput());
    await waitForPending();
    controller.abort();
    await expect(answer).resolves.toBe("stopped");
    releaseSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.browser.overlay.render).not.toHaveBeenCalled();
  });

  it("asks again when the target moved or changed after approval", async () => {
    const { host, fake, gate, waitForPending, SESSION_ID } = setup();
    const answer = gate.request(approvalInput());
    const first = await waitForPending();
    fake.state.target = target({ text: "Subscribe and pay" });
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending).toHaveLength(1);
        expect(pending[0]!.approvalId).not.toBe(first);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID))[0]!;
    expect(second.payload.targetText).toBe("Subscribe and pay");
    await resolveApproval(host, second.approvalId, { decision: "reject", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("denied");
  });

  it("re-reads focus, not the point, after approving a keyboard action", async () => {
    const { host, fake, gate, waitForPending } = setup();
    const field = target({ tagName: "INPUT", role: "textbox", text: "Card number", backendNodeId: 41 });
    fake.state.focused = field;
    // The element at the field's old point changed; a keyboard action does not land there, so it does not matter.
    fake.state.target = target({ text: "Something else" });
    const answer = gate.request(approvalInput({ target: field, targetsFocus: true }));
    const approvalId = await waitForPending();
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    expect(fake.browser.describeFocusedBeneathOverlay).toHaveBeenCalled();
    expect(fake.browser.describeTargetBeneathOverlay).not.toHaveBeenCalled();
  });

  it("asks again when focus moved to an identical-looking field during a keyboard approval", async () => {
    const { host, fake, gate, waitForPending, SESSION_ID } = setup();
    const field = target({ tagName: "INPUT", role: "textbox", text: "Card number", backendNodeId: 41 });
    fake.state.focused = field;
    const answer = gate.request(approvalInput({ target: field, targetsFocus: true }));
    const first = await waitForPending();
    // Page script moves focus to another field with the same text, role and box: only its identity differs.
    fake.state.focused = { ...field, backendNodeId: 77 };
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending).toHaveLength(1);
        expect(pending[0]!.approvalId).not.toBe(first);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID))[0]!;
    await resolveApproval(host, second.approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("asks again when nothing readable has focus after a keyboard approval", async () => {
    const { host, fake, gate, waitForPending, SESSION_ID } = setup();
    const field = target({ tagName: "INPUT", role: "textbox", text: "Card number", backendNodeId: 41 });
    fake.state.focused = field;
    const answer = gate.request(approvalInput({ target: field, targetsFocus: true }));
    const first = await waitForPending();
    fake.state.focused = null;
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending.some((approval) => approval.approvalId !== first)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID)).find(
      (approval) => approval.approvalId !== first,
    )!;
    await resolveApproval(host, second.approvalId, { decision: "reject", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("denied");
  });
  it("approves a keyboard action approved while nothing had focus, once nothing still has focus", async () => {
    // A blank page: the loop binds a placeholder target and marks that nothing had focus.
    const { host, fake, gate, waitForPending } = setup();
    fake.state.focused = null;
    const placeholder = target({ role: "", text: "", tagName: "", backendNodeId: undefined });
    const answer = gate.request(approvalInput({ target: placeholder, targetsFocus: true, nothingFocused: true }));
    const approvalId = await waitForPending();
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("approves a risk-flagged navigate by its address, without reading anything on the page", async () => {
    const { host, fake, gate, waitForPending } = setup();
    const placeholder = target({ role: "", text: "", tagName: "", backendNodeId: undefined });
    const answer = gate.request(approvalInput({ target: placeholder, navigateTo: "https://example.com/share" }));
    const approvalId = await waitForPending();
    // Something readable appearing where the placeholder points does not matter: the address is what was approved.
    fake.state.target = target({ text: "Post", role: "button", backendNodeId: 4 });
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    expect(fake.browser.describeTargetBeneathOverlay).not.toHaveBeenCalled();
  });

  it("keeps a navigate's destination, without its query, when the page changed and it asks again", async () => {
    const { host, fake, gate, waitForPending, SESSION_ID } = setup();
    const placeholder = target({ role: "", text: "", tagName: "", backendNodeId: undefined });
    const answer = gate.request(
      approvalInput({ target: placeholder, navigateTo: "https://example.com/share?token=secret" }),
    );
    const first = await waitForPending();
    fake.state.revision += 1;
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending.some((approval) => approval.approvalId !== first)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID)).find(
      (approval) => approval.approvalId !== first,
    )!;
    expect(second.preview.title).toBe(ERRAND_PAGE_CHANGED_TITLE);
    expect(second.preview.summary).toContain("This opens https://example.com/share.");
    expect(JSON.stringify(second)).not.toContain("secret");
    await resolveApproval(host, second.approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("asks again when something gained focus after a keyboard action approved with nothing focused", async () => {
    const { host, fake, gate, waitForPending, SESSION_ID } = setup();
    fake.state.focused = null;
    const placeholder = target({ role: "", text: "", tagName: "", backendNodeId: undefined });
    const answer = gate.request(approvalInput({ target: placeholder, targetsFocus: true, nothingFocused: true }));
    const first = await waitForPending();
    fake.state.focused = target({ tagName: "INPUT", role: "textbox", text: "Message", backendNodeId: 9 });
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending.some((approval) => approval.approvalId !== first)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID)).find(
      (approval) => approval.approvalId !== first,
    )!;
    // The replacement binds the newly focused field, so approving it with that field still focused goes ahead.
    await resolveApproval(host, second.approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  it("accepts a successfully inspected empty point for an approved unreadable pointer target", async () => {
    const { host, fake, gate, waitForPending } = setup();
    const unknown = target({ role: "", text: "", tagName: "", rect: { x: 0, y: 0, width: 0, height: 0 } });
    const answer = gate.request(approvalInput({ target: unknown }));
    const approvalId = await waitForPending();
    fake.state.target = null;
    await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
  });

  describe("re-asks instead of acting when the approved target is no longer the one approved", () => {
    const field = target({ tagName: "INPUT", role: "textbox", text: "Card number", backendNodeId: 41 });
    const cases: Array<{
      name: string;
      input: Partial<ErrandApprovalInput>;
      arrange: (state: { target: ErrandTargetInfo | null; focused: ErrandTargetInfo | null }) => void;
    }> = [
      {
        name: "a readable control appeared where an unreadable target was approved",
        input: { target: target({ role: "", text: "", tagName: "", rect: { x: 0, y: 0, width: 0, height: 0 } }) },
        arrange: (state) => {
          state.target = target({ text: "Delete account" });
        },
      },
      {
        name: "the focused field became a password field",
        input: { target: field, targetsFocus: true },
        arrange: (state) => {
          state.focused = { ...field, isPasswordLike: true };
        },
      },
      {
        name: "the focused field became a one-time-code field",
        input: { target: field, targetsFocus: true },
        arrange: (state) => {
          state.focused = { ...field, isOneTimeCode: true };
        },
      },
      {
        name: "the target became opaque",
        input: {},
        arrange: (state) => {
          state.target = { ...target(), isOpaque: true };
        },
      },
      {
        name: "the approved focused field had no node identity",
        input: { target: { ...field, backendNodeId: undefined }, targetsFocus: true },
        arrange: (state) => {
          state.focused = { ...field, backendNodeId: undefined };
        },
      },
      ...[null, target({ role: "", text: "", backendNodeId: undefined })].map((focused) => ({
        name: focused ? "the focused node remained unreadable without an identity" : "the unreadable focus was missing",
        input: { target: target({ role: "", text: "", backendNodeId: undefined }), targetsFocus: true },
        arrange: (state: { focused: ErrandTargetInfo | null }) => {
          state.focused = focused;
        },
      })),
    ];
    for (const { name, input, arrange } of cases) {
      it(name, async () => {
        const { host, fake, gate, waitForPending, SESSION_ID } = setup();
        fake.state.focused = field;
        const answer = gate.request(approvalInput(input));
        const first = await waitForPending();
        arrange(fake.state);
        await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
        await vi.waitFor(
          async () => {
            const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
            expect(pending.some((approval) => approval.approvalId !== first)).toBe(true);
          },
          { timeout: 5_000, interval: 20 },
        );
        const second = (await host.storage.approvals.listPendingBySession(SESSION_ID)).find(
          (approval) => approval.approvalId !== first,
        )!;
        await resolveApproval(host, second.approvalId, { decision: "reject", resolvedBy: "operator" });
        await expect(answer).resolves.toBe("denied");
      });
    }
  });

  it("expired approvals return expired", async () => {
    const past = Date.now() - ERRAND_APPROVAL_TTL_MS - 60_000;
    const { host, gate, waitForPending } = setup({ now: () => past });
    const answer = gate.request(approvalInput());
    await waitForPending();
    await expect(expirePendingApprovals(host)).resolves.toBe(1);
    await expect(answer).resolves.toBe("expired");
  });

  it("abort withdraws the pending approval and a late approve does nothing", async () => {
    const { db, host, gate, controller, waitForPending } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    const startedAt = Date.now();
    controller.abort();
    await expect(answer).resolves.toBe("stopped");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(db.approvals.get(approvalId).status).toBe("rejected");
    const resolved = db.approvalEvents.listByApprovalId(approvalId).find((event) => event.eventType === "resolved");
    expect(resolved?.payload.outcome).toBe("withdrawn");
    expect(resolved?.actorId).toBe("system:errand-stopped");
    await expect(resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" })).rejects.toThrow(
      "already resolved",
    );
    expect(db.approvals.get(approvalId).status).toBe("rejected");
  });

  it("returns stopped without asking when already aborted", async () => {
    const { db, gate, controller, SESSION_ID } = setup();
    controller.abort();
    await expect(gate.request(approvalInput())).resolves.toBe("stopped");
    expect(db.approvals.listPendingBySession(SESSION_ID)).toHaveLength(0);
  });

  it.each(["cancelled", "timed out"] as const)(
    "withdraws the pending approval when a stalled decision read is %s",
    async (mode) => {
      const started = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<void>();
      const { db, gate, controller, waitForPending } = setup({
        beforeDecisionRead: () => {
          started.resolve();
          return stalled.promise;
        },
      });
      try {
        const answer = gate.request(approvalInput());
        const result =
          mode === "cancelled"
            ? expect(answer).resolves.toBe("stopped")
            : expect(answer).rejects.toThrow("Errand approval decision read timed out.");
        const approvalId = await waitForPending();
        await started.promise;
        if (mode === "cancelled") controller.abort();
        await result;
        expect(db.approvals.get(approvalId).status).toBe("rejected");
      } finally {
        stalled.resolve();
      }
    },
    12_000,
  );

  it("records a browser approval as withheld when it wins the cancellation withdrawal race", async () => {
    const { db, deps, host, fake, gate, controller, waitForPending } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    const withdraw = deps.approvals.withdrawApproval.bind(deps.approvals);
    vi.spyOn(deps.approvals, "withdrawApproval").mockImplementationOnce(async (id, actor) => {
      await resolveApproval(host, id, { decision: "approve", resolvedBy: "operator" });
      await withdraw(id, actor);
    });
    controller.abort();
    await expect(answer).resolves.toBe("stopped");
    expect(db.approvals.get(approvalId).status).toBe("approved");
    expect(fake.browser.describeTargetBeneathOverlay).not.toHaveBeenCalled();
    expect(db.approvalEvents.listByApprovalId(approvalId)).toContainEqual(
      expect.objectContaining({
        eventType: "superseded",
        payload: expect.objectContaining({ reason: "cancelled", actedOn: false, reasked: false }),
      }),
    );
  });

  it("withdrawPending withdraws the waiting approval", async () => {
    const { db, gate, waitForPending } = setup();
    const answer = gate.request(approvalInput());
    const approvalId = await waitForPending();
    await gate.withdrawPending("system:errand-window-closed");
    await expect(answer).resolves.toBe("stopped");
    expect(db.approvals.get(approvalId).resolvedBy).toBe("system:errand-window-closed");
  });

  it("withdrawApproval leaves other pending approvals of the turn alone", async () => {
    const { db, SESSION_ID, TURN_ID } = openStorage();
    const host = createHost(db);
    const linkage = { sessionId: SESSION_ID, turnId: TURN_ID };
    const create = () =>
      createApproval(host, { kind: "browser.errand.action", riskLevel: "caution", payload: {}, preview: {}, linkage });
    const first = await create();
    const second = await create();
    await withdrawApproval(host, first.approvalId, "system:errand-stopped");
    expect(db.approvals.get(first.approvalId).status).toBe("rejected");
    expect(db.approvals.get(second.approvalId).status).toBe("pending");
    expect(
      db.approvalEvents.listByApprovalId(first.approvalId).find((event) => event.eventType === "resolved")?.payload
        .outcome,
    ).toBe("withdrawn");
    await expect(assertChatTurnToolUseOpen(host.storage, SESSION_ID, TURN_ID)).resolves.toBeUndefined();
    await expect(withdrawApproval(host, first.approvalId, "system:errand-stopped")).rejects.toThrow("already resolved");
  });

  it("stores page URLs without their query string, fragment or user info", async () => {
    const { db, host, fake, gate, waitForPending, SESSION_ID, TURN_ID } = setup();
    const hooks = errandLoopApprovalHooks(gate);
    fake.state.url = "https://shop.example/checkout?session=secret1#frag";
    const answer = hooks.requestApproval(approvalInput({ pageUrl: fake.state.url }));
    const first = await waitForPending();
    expect(db.approvals.get(first).preview.url).toBe("https://shop.example/checkout");
    expect(db.chatInlineApprovals.listByTurn(TURN_ID)[0]!.details).toMatchObject({
      pageUrl: "https://shop.example/checkout",
    });
    fake.state.url = "https://u:pw@pay.example/confirm?token=secret2#t=secret3";
    await resolveApproval(host, first, { decision: "approve", resolvedBy: "operator" });
    await vi.waitFor(
      async () => {
        const pending = await host.storage.approvals.listPendingBySession(SESSION_ID);
        expect(pending.map((item) => item.approvalId)).not.toContain(first);
        expect(pending).toHaveLength(1);
      },
      { timeout: 5_000, interval: 20 },
    );
    const second = (await host.storage.approvals.listPendingBySession(SESSION_ID))[0]!;
    expect(second.preview.url).toBe("https://pay.example/confirm");
    await resolveApproval(host, second.approvalId, { decision: "approve", resolvedBy: "operator" });
    await expect(answer).resolves.toBe("approved");
    await hooks.afterApprovedAction(AFTER_PNG);
    const superseded = db.approvalEvents.listByApprovalId(first).find((event) => event.eventType === "superseded");
    expect(superseded?.payload.pageUrl).toBe("https://pay.example/confirm");
    const after = db.approvalEvents
      .listByApprovalId(second.approvalId)
      .find((event) => event.eventType === "errand_after_screenshot");
    expect(after?.payload.pageUrl).toBe("https://pay.example/confirm");
    const stored = JSON.stringify([
      db.approvals.get(first),
      second,
      db.chatInlineApprovals.listByTurn(TURN_ID),
      db.approvalEvents.listByApprovalId(first),
      db.approvalEvents.listByApprovalId(second.approvalId),
    ]);
    expect(stored).not.toMatch(/secret|pw@/);
  });

  it.each([false, true])(
    "records the after screenshot once after an append error (committed: %s)",
    async (committed) => {
      let attempts = 0;
      const { db, host, gate, attachments, waitForPending } = setup({
        beforeReceiptAppend: () => {
          attempts += 1;
          if (!committed && attempts === 1) throw new Error("temporary append failure");
        },
        afterReceiptAppend: () => {
          if (committed && attempts === 1) throw new Error("response lost after append");
        },
      });
      const hooks = errandLoopApprovalHooks(gate);
      const answer = hooks.requestApproval(approvalInput());
      const approvalId = await waitForPending();
      await resolveApproval(host, approvalId, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("approved");
      await Promise.all([hooks.afterApprovedAction(AFTER_PNG), hooks.afterApprovedAction(AFTER_PNG)]);
      expect(attempts).toBe(committed ? 1 : 2);
      expect(attachments.upload).toHaveBeenLastCalledWith(
        expect.objectContaining({ fileName: "errand-after.png", bytes: AFTER_PNG, mimeType: "image/png" }),
      );
      const after = db.approvalEvents
        .listByApprovalId(approvalId)
        .filter((event) => event.eventType === "errand_after_screenshot");
      expect(after).toHaveLength(1);
      expect(after[0]?.payload).toMatchObject({
        screenshotAttachmentId: "attachment-2",
        screenshotSha256: createHash("sha256").update(AFTER_PNG).digest("hex"),
      });
      // Only once per approval.
      await hooks.afterApprovedAction(AFTER_PNG);
      expect(attachments.upload).toHaveBeenCalledTimes(2);
    },
  );
});

describe("browser errand drag approval binding", () => {
  function dragSetup() {
    const h = setup();
    const endpoints = {
      source: target({
        x: 10,
        y: 20,
        tagName: "DIV",
        role: "listitem",
        text: "Report",
        backendNodeId: 101,
        rect: { x: 0, y: 10, width: 20, height: 20 },
      }),
    };
    h.fake.state.target = target({ text: "Delete", backendNodeId: 202 });
    h.fake.browser.describeTargetBeneathOverlay.mockImplementation(async (x, y) =>
      x === 10 && y === 20 ? endpoints.source : h.fake.state.target,
    );
    const input = {
      ...approvalInput({ category: "delete", title: 'Drag "Report" onto "Delete"', target: h.fake.state.target }),
      dragSource: endpoints.source,
    };
    return { ...h, endpoints, input };
  }

  it("approves an unchanged source and destination and records both targets", async () => {
    const h = dragSetup();
    const answer = h.gate.request(h.input);
    try {
      const id = await h.waitForPending();
      await resolveApproval(h.host, id, { decision: "approve", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("approved");
      expect(h.fake.browser.describeTargetBeneathOverlay).toHaveBeenCalledWith(10, 20);
      expect(h.fake.browser.describeTargetBeneathOverlay).toHaveBeenCalledWith(100, 200);
      expect(h.db.approvals.get(id).payload).toMatchObject({
        targetText: "Delete",
        dragSourceText: "Report",
        dragSourceRect: h.input.dragSource.rect,
      });
    } finally {
      h.controller.abort();
      await answer;
    }
  });

  it.each(["source", "destination"] as const)("re-asks when the approved drag %s changes", async (changed) => {
    const h = dragSetup();
    const answer = h.gate.request(h.input);
    try {
      const first = await h.waitForPending();
      if (changed === "source")
        h.endpoints.source = { ...h.endpoints.source, text: "Other report", backendNodeId: 303 };
      else h.fake.state.target = target({ text: "Publish", backendNodeId: 404 });
      await resolveApproval(h.host, first, { decision: "approve", resolvedBy: "operator" });

      let second = "";
      await vi.waitFor(
        async () => {
          const pending = await h.host.storage.approvals.listPendingBySession(h.SESSION_ID);
          const next = pending.find((approval) => approval.approvalId !== first);
          expect(next).toBeDefined();
          second = next!.approvalId;
        },
        { timeout: 5_000, interval: 20 },
      );
      const record = h.db.approvals.get(second);
      expect(record.preview.title).toBe(ERRAND_PAGE_CHANGED_TITLE);
      expect(record.payload).toMatchObject({
        targetText: changed === "destination" ? "Publish" : "Delete",
        dragSourceText: changed === "source" ? "Other report" : "Report",
      });
      await resolveApproval(h.host, second, { decision: "reject", resolvedBy: "operator" });
      await expect(answer).resolves.toBe("denied");
      expect(h.db.approvalEvents.listByApprovalId(first)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventType: "superseded",
            payload: expect.objectContaining({ actedOn: false, reasked: true }),
          }),
        ]),
      );
    } finally {
      h.controller.abort();
      await answer;
    }
  });

  it.each(["deny", "cancel"] as const)("preserves %s while both drag targets are bound", async (decision) => {
    const h = dragSetup();
    const answer = h.gate.request(h.input);
    try {
      const id = await h.waitForPending();
      if (decision === "cancel") h.controller.abort();
      else await resolveApproval(h.host, id, { decision: "reject", resolvedBy: "operator" });
      await expect(answer).resolves.toBe(decision === "cancel" ? "stopped" : "denied");
      expect(
        h.db.approvalEvents.listByApprovalId(id).some((event) => event.eventType === "errand_after_screenshot"),
      ).toBe(false);
    } finally {
      h.controller.abort();
      await answer;
    }
  });

  it("bounds re-asks when only the drag source keeps changing", async () => {
    const h = dragSetup();
    const answer = h.gate.request(h.input);
    const decided = new Set<string>();
    let settled: string | undefined;
    const observed = answer.then((value) => {
      settled = value;
      return value;
    });
    try {
      for (let round = 0; round <= ERRAND_MAX_PAGE_CHANGED_REASKS; round += 1) {
        let id = "";
        const deadline = Date.now() + 5_000;
        while (!id) {
          if (settled !== undefined) {
            throw new Error("The drag settled before its changed source was approved again: " + settled);
          }
          const pending = await h.host.storage.approvals.listPendingBySession(h.SESSION_ID);
          id = pending.find((approval) => !decided.has(approval.approvalId))?.approvalId ?? "";
          if (!id) {
            if (Date.now() >= deadline) throw new Error("No replacement drag approval was created.");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        decided.add(id);
        h.endpoints.source = { ...h.endpoints.source, text: "Report " + round };
        await resolveApproval(h.host, id, { decision: "approve", resolvedBy: "operator" });
      }
      await expect(observed).resolves.toBe("denied");
      expect(h.gate.lastReason).toBe(ERRAND_PAGE_KEPT_CHANGING_REASON);
      expect(decided.size).toBe(ERRAND_MAX_PAGE_CHANGED_REASKS + 1);
    } finally {
      h.controller.abort();
      await observed;
    }
  });
});
