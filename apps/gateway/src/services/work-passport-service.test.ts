import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertWorkPassportRecord,
  type WorkPassportBaselineUpdateInput,
  type WorkPassportDomain,
} from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import { OperatorProfileService } from "./operator-profile-service.js";
import { WorkPassportService } from "./work-passport-service.js";

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createHarness() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-work-passport-"));
  tempRoots.push(rootDir);
  const storage = new Storage({
    dbPath: path.join(rootDir, "runtime.sqlite"),
    transcriptsDir: path.join(rootDir, "transcripts"),
    auditDir: path.join(rootDir, "audit"),
  });
  const workspace = storage.workspaces.create({ name: "Work Passport test" });
  const operatorProfiles = new OperatorProfileService({
    storage: createSqliteAsyncStorage(storage),
    isFeatureEnabled: () => false,
  });
  return {
    storage,
    workspaceId: workspace.workspaceId,
    service: new WorkPassportService(operatorProfiles),
    operatorProfiles,
  };
}

describe("WorkPassportService", () => {
  it("classifies the task without claiming a boundary when no operator baseline exists", async () => {
    const { service, workspaceId } = await createHarness();
    const passport = await service.classify(workspaceId, "Debug the TypeScript API and run the database tests.");

    expect(passport.taskSignals.map((signal) => signal.domain)).toContain("engineering");
    expect(passport.boundary).toBe("baseline_not_configured");
    expect(passport.operatorCorrectionAllowed).toBe(true);
    expect(passport.limitations.join(" ")).toContain("not an occupation");
    expect(() => assertWorkPassportRecord(passport)).not.toThrow();
    expect(
      (await service.classify(workspaceId, "Debug the TypeScript API and run the database tests.")).passportId,
    ).toBe(passport.passportId);
  });

  it("uses only the explicit workspace baseline to distinguish within- and cross-domain work", async () => {
    const { service, workspaceId } = await createHarness();
    const baseline = await service.updateBaseline({
      workspaceId,
      roleLabel: "Product engineer",
      primaryDomains: ["engineering", "design"],
    });

    expect(baseline.configured).toBe(true);
    expect((await service.classify(workspaceId, "Debug the software API.")).boundary).toBe("within_baseline");
    expect((await service.classify(workspaceId, "Prepare the tax and investment recommendation.")).boundary).toBe(
      "cross_domain",
    );
  });

  it("classifies mixed engineering and finance work for independent review", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering"] });

    const passport = await service.classify(
      workspaceId,
      "Debug the software API and compare the tax and investment data.",
    );

    expect(passport.taskSignals.map((signal) => signal.domain)).toEqual(
      expect.arrayContaining(["engineering", "finance"]),
    );
    expect(passport.boundary).toBe("mixed");
    expect(passport.consequence).toBe("moderate");
    expect(passport.review.posture).toBe("independent_review");
    expect(passport.actionPosture).toBe("ready_for_review");
    expect(() => assertWorkPassportRecord(passport)).not.toThrow();
  });

  it("asks the model to back up important facts whenever a message leaves the person's fields", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, primaryDomains: ["engineering"] });
    const askedFor = async (message: string) =>
      (await service.classify(workspaceId, message)).evidenceRequirements.includes(
        "Back up important facts with a source or evidence the reader can check.",
      );

    // Nothing else about marketing asks for this: only some fields have a request of their own.
    expect(await askedFor("Write a marketing campaign for our spring launch.")).toBe(true);
    expect(await askedFor("Debug the software API and write a marketing campaign for it.")).toBe(true);
    expect(await askedFor("Debug the software API.")).toBe(false);
    expect(await askedFor("Hello there.")).toBe(false);
  });

  it("keeps an undisplayed sensitive domain in the review and evidence requirements", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, primaryDomains: ["design", "engineering", "marketing"] });

    const passport = await service.classify(
      workspaceId,
      "Review the software API, Figma wireframe, and marketing campaign. Recommend a decision about the contract.",
    );

    expect(passport.taskSignals.map((signal) => signal.domain)).toEqual(["design", "engineering", "marketing"]);
    expect(passport.boundary).toBe("mixed");
    expect(passport.review.posture).toBe("domain_expert_required");
    expect(passport.evidenceRequirements).toContain("Cite current primary sources for material factual claims.");
  });

  it("requires expert review for consequential high-stakes work and never grants action authority", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering"] });

    const passport = await service.classify(workspaceId, "Approve and sign this legal contract for the company.");

    expect(passport.consequence).toBe("high");
    expect(passport.review.posture).toBe("domain_expert_required");
    expect(passport.actionPosture).toBe("approval_before_external_action");
    expect(passport.limitations.join(" ")).toContain("does not grant tools");
  });

  it("says why it did not save a description that looks like a key, and keeps what was saved before", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering"] });
    const refused = await service
      .updateBaseline({
        workspaceId,
        roleLabel: "My API key is sk-abcdef0123456789abcdef.",
        primaryDomains: ["engineering", "design"],
      })
      .catch((error: unknown) => error);

    expect(refused).toMatchObject({ code: "FIELD_INVALID", httpStatus: 400, details: { field: "roleLabel" } });
    expect((refused as Error).message).toBe(
      "The description of what you do looks like a password or key, so nothing was saved.",
    );
    expect(await service.getBaseline(workspaceId)).toMatchObject({
      roleLabel: "Engineer",
      primaryDomains: ["engineering"],
    });
  });

  it("replaces only what the caller read as saved, not what somebody saved after that", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering", "design"] });
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["legal"] });

    const late = { workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering", "design", "sales"] as const };
    const save = (expectedBaseline: WorkPassportBaselineUpdateInput["expectedBaseline"]) =>
      service.updateBaseline({ ...late, primaryDomains: [...late.primaryDomains], expectedBaseline });
    for (const seen of [
      { roleLabel: "Engineer", primaryDomains: ["engineering", "design"] as WorkPassportDomain[] },
      { roleLabel: "Designer", primaryDomains: ["legal"] as WorkPassportDomain[] },
      { primaryDomains: ["legal"] as WorkPassportDomain[] },
      { roleLabel: "Engineer", primaryDomains: [] },
    ])
      await expect(save(seen)).rejects.toMatchObject({ code: "WRITE_CONFLICT", httpStatus: 409 });
    expect(await service.getBaseline(workspaceId)).toMatchObject({ roleLabel: "Engineer", primaryDomains: ["legal"] });

    await save({ roleLabel: "Engineer", primaryDomains: ["legal"] });
    // The order of the fields means nothing.
    await save({ roleLabel: "Engineer", primaryDomains: ["sales", "design", "engineering"] });
    expect((await service.getBaseline(workspaceId)).primaryDomains).toEqual(["engineering", "design", "sales"]);
  });

  it("keeps only one of two saves that began from the same entries", async () => {
    const { service, workspaceId } = await createHarness();
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering"] });
    const save = (domain: WorkPassportDomain) =>
      service.updateBaseline({
        workspaceId,
        roleLabel: "Engineer",
        primaryDomains: [domain],
        expectedBaseline: { roleLabel: "Engineer", primaryDomains: ["engineering"] },
      });

    const results = await Promise.allSettled([save("legal"), save("sales")]);

    const saved = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    expect(refused).toEqual([
      expect.objectContaining({
        code: "WRITE_CONFLICT",
        httpStatus: 409,
        message: "Your work was changed somewhere else, so nothing was saved.",
      }),
    ]);
    expect((await service.getBaseline(workspaceId)).primaryDomains).toEqual(saved[0]?.primaryDomains);
  });

  it("doesn't take a profile that Chat made meanwhile for a change of these entries", async () => {
    const { service, workspaceId, operatorProfiles } = await createHarness();
    expect((await service.getBaseline(workspaceId)).revision).toBeUndefined();
    await operatorProfiles.recordOperatorProfileFacts(workspaceId, {
      authority: "operator",
      facts: [{ kind: "fact", content: "Lives in Lisbon.", confidence: 1, sourceRef: "manual" }],
    });

    await service.updateBaseline({
      workspaceId,
      roleLabel: "Runs an online shop",
      primaryDomains: [],
      expectedBaseline: { primaryDomains: [] },
    });
    expect(await service.getBaseline(workspaceId)).toMatchObject({ roleLabel: "Runs an online shop" });
  });

  it("tells the model what the person does and which fields they know well, in words", async () => {
    const { service, workspaceId, operatorProfiles } = await createHarness();
    await operatorProfiles.recordOperatorProfileFacts(workspaceId, {
      authority: "operator",
      facts: [{ kind: "fact", content: "Lives in Lisbon.", confidence: 1, sourceRef: "manual" }],
    });
    await service.updateBaseline({
      workspaceId,
      roleLabel: "Runs an online shop",
      primaryDomains: ["sales", "human_resources"],
    });

    expect(await operatorProfiles.composeFrozenProfileDigest(workspaceId)).toBe(
      [
        "Operator profile (durable; persists across sessions):",
        "Facts:\n- Lives in Lisbon.\n- What they do: Runs an online shop\n- Fields they know well: sales, human resources",
      ].join("\n\n"),
    );
  });

  it("preserves operator-profile facts outside the Work Passport namespace", async () => {
    const { service, workspaceId, operatorProfiles } = await createHarness();
    await operatorProfiles.recordOperatorProfileFacts(workspaceId, {
      authority: "operator",
      facts: [{ kind: "preference", content: "Prefer concise updates.", confidence: 1, sourceRef: "manual" }],
    });

    await service.updateBaseline({ workspaceId, roleLabel: "Researcher", primaryDomains: ["research"] });
    await service.updateBaseline({ workspaceId, roleLabel: "Engineer", primaryDomains: ["engineering"] });

    const profile = await operatorProfiles.ensureOperatorProfile(workspaceId);
    expect(profile.facts.some((fact) => fact.sourceRef === "manual")).toBe(true);
    expect(profile.facts.filter((fact) => fact.sourceRef?.startsWith("work-passport:domain:"))).toHaveLength(1);
    expect((await service.getBaseline(workspaceId)).primaryDomains).toEqual(["engineering"]);
  });
});
