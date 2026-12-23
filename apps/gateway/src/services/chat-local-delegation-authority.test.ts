import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import {
  readDurableChatTurnExecutionPayloadAuthority,
  type DelegatedFilesystemScopeControl,
} from "@goatcitadel/contracts";
import { CONFIRMED_DELEGATION_WORKFLOW } from "./chat-confirmed-delegation-service.js";
import { assertLocalDelegationTurnAuthority } from "./chat-local-delegation-authority.js";
import { CHAT_TURN_CONTROL_KEY } from "./chat-turn-control.js";
import { buildDelegatedFilesystemScopeControl } from "./delegated-work-result-service.js";
import { seedLocalDelegationAuthority } from "../../test/fixtures/local-delegation.js";

describe("canonical local delegation authority", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-local-authority-"));
  const raw = new Storage({
    dbPath: path.join(root, "gateway.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  });
  const storage = createSqliteAsyncStorage(raw);
  let fixture: Awaited<ReturnType<typeof seedLocalDelegationAuthority>>;
  beforeAll(async () => {
    fixture = await seedLocalDelegationAuthority(storage);
  });
  afterAll(() => {
    raw.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("accepts an actual canonical request claim without manufacturing a profile", async () => {
    await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).resolves.toBeUndefined();
    expect(raw.chatTurnCapabilityProfiles.findByTurn(fixture.input.turnId)).toBeUndefined();
    expect(raw.chatDelegationSteps.get("local-step").durableRunId).toBeUndefined();
  });

  it.each([
    "session",
    "turn",
    "user-message",
    "assistant-message",
    "request-actor",
    "policy-task",
    "material",
    "no-claim",
  ])("rejects %s mismatch before any durable child exists", async (kind) => {
    const input = structuredClone(fixture.input);
    if (kind === "session") input.sessionId = "foreign";
    if (kind === "turn") input.turnId = "foreign";
    if (kind === "user-message") input.userMessageId = "foreign";
    if (kind === "assistant-message") input.assistantMessageId = "foreign";
    if (kind === "request-actor") input.request.authActorId = "foreign";
    if (kind === "policy-task") input.request.policyTaskId = "foreign";
    if (kind === "material") input.admission!.admittedRequest.content = "different";
    if (kind === "no-claim") input.admission!.requestClaim = undefined;
    await expect(assertLocalDelegationTurnAuthority(storage, input)).rejects.toThrow("Local delegated Chat requires");
    expect(raw.durableRuns.listRuns()).toHaveLength(1);
  });

  const rollback = new Error("restore fixture");
  async function changed(change: () => Promise<unknown>, run: () => Promise<void>) {
    await expect(
      storage.runImmediateTransaction(async () => {
        await change();
        await run();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }
  it.each(["automatic", "wrong-step", "parent-cancelled", "parent-archived", "dispatch-expired", "child-turn-drift"])(
    "rejects current canonical %s drift",
    async (kind) => {
      await changed(
        async () => {
          if (kind === "automatic")
            await storage.chatDelegationRuns.patch("local-delegation", { workflowTemplate: "auto_fanout" });
          if (kind === "wrong-step")
            await storage.chatDelegationSteps.patch("local-step", { childSessionId: "foreign" });
          if (kind === "parent-cancelled")
            await storage.durableRuns.updateRun({ runId: "local-parent-run", status: "cancelled" });
          if (kind === "parent-archived")
            await storage.chatSessionMeta.patch("local-parent-session", { lifecycleStatus: "archived" });
          if (kind === "dispatch-expired") {
            const expired = raw.db
              .prepare("UPDATE chat_delegation_steps SET dispatch_claim_expires_at = ? WHERE step_id = ?")
              .run("2000-01-01T00:00:00.000Z", "local-step");
            expect(expired.changes).toBe(1);
          }
          if (kind === "child-turn-drift")
            await storage.chatDelegationSteps.patch("local-step", { childTurnId: "foreign" });
        },
        async () => {
          await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).rejects.toThrow();
        },
      );
    },
  );

  describe("a child with a server-owned Git scope", () => {
    /** Puts the parent chat in a new project and scopes the child to it, then applies the drift under test. */
    const scopeChild = async (drift: Partial<DelegatedFilesystemScopeControl> = {}) => {
      const { projectId } = await storage.chatProjects.create({ name: "Local", workspacePath: "local" });
      await storage.chatSessionProjects.assign("local-parent-session", projectId);
      const scope = buildDelegatedFilesystemScopeControl({
        rootPath: root,
        projectId,
        workingPath: ".",
        approvedPaths: ["src", "."],
        dispatchGeneration: "a".repeat(64),
      });
      await storage.chatDelegationSteps.patch("local-step", { scopeControl: { ...scope, ...drift } });
    };

    it("accepts the scope of the parent chat's current project", async () => {
      await changed(
        () => scopeChild(),
        async () => {
          await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).resolves.toBeUndefined();
        },
      );
    });

    it.each<[string, () => Promise<unknown>]>([
      ["was widened after it was issued", () => scopeChild({ approvedPaths: [".", "elsewhere"] })],
      ["names no project", () => scopeChild({ projectId: undefined })],
      [
        "belongs to a project the parent chat has left",
        async () => {
          await scopeChild();
          const next = await storage.chatProjects.create({ name: "Next", workspacePath: "next" });
          await storage.chatSessionProjects.assign("local-parent-session", next.projectId);
        },
      ],
    ])("rejects a scope that %s", async (_case, drift) => {
      await changed(drift, async () => {
        await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).rejects.toThrow(
          "Local delegated Chat requires",
        );
      });
    });
  });

  const confirmedProposal = {
    promptId: "confirmed-prompt",
    bindingHash: "b".repeat(64),
    objective: "One reviewed child",
    roles: ["researcher"],
  };
  async function confirmPlan(control: Record<string, unknown>, optionId = "run_plan"): Promise<void> {
    const parent = await storage.durableRuns.getRun("local-parent-run");
    await storage.durableRuns.updateRun({
      runId: parent.runId,
      status: parent.status,
      payload: {
        ...parent.payload,
        userInputResponses: [{ promptId: confirmedProposal.promptId, response: { kind: "single_select", optionId } }],
      },
      metadata: { ...parent.metadata, [CHAT_TURN_CONTROL_KEY]: control },
    });
    await storage.chatDelegationRuns.patch("local-delegation", {
      workflowTemplate: CONFIRMED_DELEGATION_WORKFLOW,
      executionPlanId: confirmedProposal.promptId,
    });
  }

  describe("a child of a plan the operator confirmed", () => {
    const proposal = confirmedProposal;

    it("accepts the exact accepted plan", async () => {
      await changed(
        () => confirmPlan({ delegationProposal: proposal }),
        async () => {
          await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).resolves.toBeUndefined();
        },
      );
    });

    it.each<[string, Record<string, unknown>, string?]>([
      ["has no stored proposal", {}],
      ["was declined", { delegationProposal: { ...proposal, declined: true } }],
      ["was answered with a direct reply", { delegationProposal: proposal }, "answer_directly"],
      ["has another prompt", { delegationProposal: { ...proposal, promptId: "other" } }],
      ["has another objective", { delegationProposal: { ...proposal, objective: "Something else" } }],
      ["has another role", { delegationProposal: { ...proposal, roles: ["coder"] } }],
      [
        "belongs to a turn whose tool use was closed",
        { delegationProposal: proposal, toolClosure: { outcome: "denied", actorId: "operator", closedAt: "now" } },
      ],
    ])("rejects a plan that %s", async (_case, control, optionId) => {
      await changed(
        () => confirmPlan(control, optionId),
        async () => {
          await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).rejects.toThrow(
            "Local delegated Chat requires",
          );
        },
      );
    });
  });

  it("does not accept a hash-valid generic durable row without its actual Chat admission binding", async () => {
    await changed(
      async () => {
        const parent = await storage.durableRuns.getRun("local-parent-run");
        const payload = { ...parent.payload, admissionId: "missing-admission" };
        expect(
          readDurableChatTurnExecutionPayloadAuthority({
            workflowKey: parent.workflowKey,
            durableRunId: parent.runId,
            payload,
          }),
        ).toBeTruthy();
        await storage.durableRuns.updateRun({ runId: parent.runId, status: parent.status, payload });
      },
      async () => {
        await expect(assertLocalDelegationTurnAuthority(storage, fixture.input)).rejects.toThrow();
      },
    );
  });

  it("rejects a different operator adopting the parent even when its own input actor is internally consistent", async () => {
    const input = structuredClone(fixture.input);
    input.request.operatorId = "other-operator";
    input.request.authActorId = "other-operator";
    input.admission!.requestActor = {
      ...input.admission!.requestActor,
      actorId: "other-operator",
      operatorId: "other-operator",
      authActorId: "other-operator",
    };
    await expect(assertLocalDelegationTurnAuthority(storage, input)).rejects.toThrow("Local delegated Chat requires");
    expect(raw.durableRuns.listRuns()).toHaveLength(1);
  });

  it("requires exact canonical replay binding and permits attention detach without redispatch", async () => {
    const admission = await fixture.admitChild();
    const input = { ...fixture.input, admission };
    await expect(assertLocalDelegationTurnAuthority(storage, input)).resolves.toBeUndefined();
    await storage.durableChildWatchers.detach("delegation-child:local-step");
    await expect(assertLocalDelegationTurnAuthority(storage, input)).resolves.toBeUndefined();
    for (const mutation of [
      { leaseOwnerId: "other" },
      { attemptCount: admission.durableClaim!.attemptCount + 1 },
      { durableRunId: "other" },
    ]) {
      await expect(
        assertLocalDelegationTurnAuthority(storage, {
          ...input,
          admission: { ...admission, durableClaim: { ...admission.durableClaim!, ...mutation } },
        }),
      ).rejects.toThrow();
    }
    // A denial inside a confirmed child closes the parent's tool use, and the child must still be able to finish.
    await changed(
      () =>
        confirmPlan({
          delegationProposal: confirmedProposal,
          toolClosure: { outcome: "denied", actorId: "operator", closedAt: "now" },
        }),
      async () => {
        await expect(assertLocalDelegationTurnAuthority(storage, input)).resolves.toBeUndefined();
      },
    );
    await changed(
      () => storage.chatDelegationSteps.patch("local-step", { durableRunId: "other" }),
      async () => {
        await expect(assertLocalDelegationTurnAuthority(storage, input)).rejects.toThrow();
      },
    );
    expect(raw.durableRuns.listRuns()).toHaveLength(2);
    expect(raw.chatTurnCapabilityProfiles.findByTurn(input.turnId)).toBeUndefined();
  });
});
