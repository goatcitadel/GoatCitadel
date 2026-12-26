import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ApprovalEffectRepository } from "./approval-effect-repo.js";
import { ApprovalRepository } from "./approval-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();
const KIND = "citadel_ward.integration_action";
const EFFECT_KIND = "citadel_ward_integration_action_apply";
const KEY_ID = "a".repeat(32);

afterEach(() => tempDbs.cleanup());

function setup() {
  const db = tempDbs.open({ dbPath: tempDbs.path("goatcitadel-unsettled-sealed") });
  const approvals = new ApprovalRepository(db);
  const effects = new ApprovalEffectRepository(db);
  const open = (keyId: string) =>
    approvals.create({
      kind: KIND,
      riskLevel: "caution",
      payload: { payloadHash: "hash", sealedRequest: { v: 1, keyId } },
      preview: {},
    });
  return { approvals, effects, open };
}

describe("ApprovalRepository.hasUnsettledSealedRequest", () => {
  it("counts a pending request of the kind, except one sealed under the given key", () => {
    const { approvals, open } = setup();
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), false);
    open(KEY_ID);
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), true);
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND, "b".repeat(32)), true);
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND, KEY_ID), false);
    assert.equal(approvals.hasUnsettledSealedRequest("citadel_ward.a2a_outbound", EFFECT_KIND), false);
  });

  it("keeps counting an approved request until its effect settles, and never a rejected one", () => {
    const { approvals, effects, open } = setup();
    const approved = open(KEY_ID);
    approvals.resolve(approved.approvalId, { decision: "approve", resolvedBy: "operator" });
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), true);
    const effect = { approvalId: approved.approvalId, targetKind: "citadel_ward_action", targetId: "x" } as const;
    effects.upsert({ ...effect, effectKind: EFFECT_KIND });
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), true);
    const now = new Date();
    const claimed = effects.claimNextPendingEffect(
      "worker",
      now.toISOString(),
      new Date(now.getTime() + 60_000).toISOString(),
    );
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), true);
    assert.ok(effects.completeEffect(claimed!.effectId, "worker", claimed!.version, {}));
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), false);

    const rejected = open(KEY_ID);
    approvals.resolve(rejected.approvalId, { decision: "reject", resolvedBy: "operator" });
    assert.equal(approvals.hasUnsettledSealedRequest(KIND, EFFECT_KIND), false);
  });
});
