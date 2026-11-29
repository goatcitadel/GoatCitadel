import { describe, expect, it } from "vitest";
import {
  RUNTIME_REPAIR_DETECTOR_IDS,
  type RuntimeRepairFinding,
  type RuntimeRepairSweepSnapshot,
} from "@goatcitadel/contracts";
import {
  buildRepairsPage,
  presentAutomaticRepairs,
  presentRepairCheck,
  presentRepairFinding,
} from "./repairs-page-model";

function finding(overrides: Partial<RuntimeRepairFinding> = {}): RuntimeRepairFinding {
  return {
    findingId: "finding-1",
    detectorId: "approval.resolved-wait-not-woken",
    detectorVersion: 1,
    fingerprint: "fp-1",
    subject: { runId: "run/1", approvalId: "approval-1" },
    summary: "An approval was answered, but the run waiting on it never continued.",
    proposedTier: "automatic",
    facts: { approvalStatus: "approved", minutesSinceResolved: 12 },
    state: "observed",
    firstSeenAt: "2026-11-27T11:50:00.000Z",
    lastSeenAt: "2026-11-27T12:00:00.000Z",
    seenCount: 3,
    ...overrides,
  };
}

function snapshot(overrides: Partial<RuntimeRepairSweepSnapshot> = {}): RuntimeRepairSweepSnapshot {
  return {
    mode: "detect_only",
    ready: true,
    lastTickAt: "2026-11-27T12:00:00.000Z",
    automatic: {
      enabled: false,
      blockedBy: "flag_off",
      attemptsLastHour: 0,
      maxPerHour: 5,
      maxPerRun: 1,
      maxAgeHours: 24,
      workflows: ["chat.turn.execute"],
    },
    settingsProblems: [],
    detectors: RUNTIME_REPAIR_DETECTOR_IDS.map((detectorId) => ({
      detectorId,
      lastRunAt: "2026-11-27T12:00:00.000Z",
      truncated: false,
    })),
    open: [],
    recentlyCleared: [],
    ...overrides,
  };
}

describe("repairs page model", () => {
  it("says when the first check has not run", () => {
    expect(buildRepairsPage(snapshot({ ready: false, lastTickAt: undefined })).state).toBe("first_check_pending");
  });

  it("says nothing looks stuck only after a check ran and every check could read its source", () => {
    expect(buildRepairsPage(snapshot()).state).toBe("all_clear");
  });

  it("never calls the page clear when a check could not run", () => {
    const page = buildRepairsPage(
      snapshot({
        detectors: [
          {
            detectorId: "approval.expiry-lagging",
            lastRunAt: "2026-11-27T12:00:00.000Z",
            truncated: false,
            lastError: "x",
          },
        ],
      }),
    );
    expect(page.state).toBe("findings");
    expect(page.intro).toBe("Some checks are incomplete. See Checks for details.");
  });

  it.each([
    ["truncated", { truncated: true }, "Only the newest ones were checked"],
    ["not yet run", { lastRunAt: undefined }, "Not checked yet"],
    ["missing", null, "Not checked yet"],
  ] as const)("reports incomplete coverage when a check is %s", (_state, override, note) => {
    const current = snapshot();
    const [first, ...remaining] = current.detectors;
    const detectors = override ? [{ ...first!, ...override }, ...remaining] : remaining;
    const page = buildRepairsPage({ ...current, detectors });
    expect(page.state).toBe("findings");
    expect(page.intro).toBe("Some checks are incomplete. See Checks for details.");
    expect(page.checks[0]?.note).toBe(note);
  });

  it("leads with a sentence and counts that say what they mean", () => {
    const page = buildRepairsPage(
      snapshot({ open: [finding(), finding({ findingId: "f-2", fingerprint: "fp-2" })], recentlyCleared: [finding()] }),
    );
    expect(page.state).toBe("findings");
    expect(page.intro).toBe("2 things look stuck as of the last check. GoatCitadel checks every 5 minutes.");
    expect(page.metrics.map((metric) => [metric.term, metric.value])).toEqual([
      ["Open", "2"],
      ["Cleared recently", "1"],
      ["Fixed automatically (shown here)", "0"],
    ]);
  });

  it("does not count a just-repaired finding as stuck", () => {
    const repaired = finding({
      findingId: "f-r",
      fingerprint: "fp-r",
      detectorId: "durable.dead-letter",
      state: "repaired",
      repair: {
        recipeId: "durable.dead-letter.recover-once",
        outcome: "succeeded",
        at: "2026-11-27T12:00:00.000Z",
        detail: "Retried once automatically. The run is queued to run again.",
      },
    });
    expect(buildRepairsPage(snapshot({ open: [repaired] })).intro).toBe(
      "Nothing looks stuck. 1 thing was fixed automatically. GoatCitadel clears each repair once a check confirms the problem is gone.",
    );
    const page = buildRepairsPage(
      snapshot({ open: [repaired, finding()], recentlyCleared: [{ ...repaired, state: "cleared" }] }),
    );
    expect(page.intro).toBe(
      "1 thing looks stuck as of the last check. 1 thing was fixed automatically. GoatCitadel clears each repair once a check confirms the problem is gone. GoatCitadel checks every 5 minutes.",
    );
    expect(page.metrics.at(-1)).toEqual({ term: "Fixed automatically (shown here)", value: "2" });
    expect(page.open[0]).toMatchObject({
      badgeKind: "repaired",
      badge: { label: "Fixed automatically", tone: "done" },
      repairNote: "Retried once automatically. The run is queued to run again.",
    });
  });

  it("labels each finding by where it stands", () => {
    const dead = { detectorId: "durable.dead-letter" as const, proposedTier: "automatic" as const };
    expect(presentRepairFinding(finding(dead)).badge.label).toBe("Can be retried automatically");
    expect(presentRepairFinding(finding(dead), true).badge.label).toBe("Will be retried automatically");
    const manual = presentRepairFinding(
      finding({
        ...dead,
        state: "manual_required",
        repair: {
          recipeId: "durable.dead-letter.recover-once",
          outcome: "not_eligible",
          at: "2026-11-27T12:00:00.000Z",
          detail: "This run was already recovered once, so another try needs you.",
        },
      }),
      true,
    );
    expect(manual).toMatchObject({ badgeKind: "manual", badge: { label: "Needs you" }, repaired: false });
    expect(manual.technical).toContainEqual(["Repair result", "not_eligible"]);
  });

  it.each(["automatic", "report"] as const)("marks cleared %s findings as resolved", (proposedTier) => {
    expect(presentRepairFinding(finding({ proposedTier, state: "cleared" }), true)).toMatchObject({
      badgeKind: "cleared",
      badge: { label: "Cleared", tone: "neutral" },
      repaired: false,
    });
  });

  it("sends a stopped run that needs you straight to its Inbox recover item", () => {
    const dead = {
      detectorId: "durable.dead-letter" as const,
      subject: { runId: "run-9", deadLetterId: "dead 1" },
      proposedTier: "proposed" as const,
      facts: { transient: false, reason: "payload rejected", inboxWorkspaceId: "team a" },
    };
    const presented = presentRepairFinding(finding(dead));
    expect(presented.link).toEqual({
      href: "/inbox?item=dead_letter%3Adead+1&workspaceId=team+a",
      label: "Recover in Inbox",
    });
    expect(presented.technical).toContainEqual(["Inbox workspace", "team a"]);
    // Automatic repairs off: it could be retried, so the operator can recover it now.
    expect(presentRepairFinding(finding({ ...dead, proposedTier: "automatic" })).link?.label).toBe("Recover in Inbox");
    // A retry the sweep will make itself, or already made, opens the run instead.
    expect(presentRepairFinding(finding({ ...dead, proposedTier: "automatic" }), true).link?.label).toBe("Open run");
    expect(presentRepairFinding(finding({ ...dead, state: "repaired" })).link?.label).toBe("Open run");
  });

  it("offers no recovery for a stopped run that already cleared", () => {
    const cleared = {
      detectorId: "durable.dead-letter" as const,
      subject: { runId: "run-9", deadLetterId: "dead-1" },
      proposedTier: "proposed" as const,
      state: "cleared" as const,
      seenCount: 1,
    };
    const listed = presentRepairFinding(finding({ ...cleared, facts: { transient: false, inboxWorkspaceId: "one" } }));
    expect(listed.link).toEqual({ href: "/work/runs/run-9", label: "Open run" });
    const unlisted = presentRepairFinding(finding({ ...cleared, facts: { transient: false, inboxListed: false } }));
    expect(unlisted.detail).toBe("");
  });

  it("says plainly when no Inbox lists a stopped run", () => {
    const presented = presentRepairFinding(
      finding({
        detectorId: "durable.dead-letter",
        subject: { runId: "run-9", deadLetterId: "dead-1" },
        proposedTier: "proposed",
        facts: { transient: false, reason: "x", inboxListed: false },
        seenCount: 1,
      }),
    );
    // The fact also covers a missing run or conflicting workspaces, so the copy names no cause.
    expect(presented.detail).toBe("No Inbox lists this stopped run");
    expect(presented.link).toEqual({ href: "/work/runs/run-9", label: "Open run" });
  });

  it("explains whether automatic repairs run", () => {
    const base = snapshot().automatic;
    expect(presentAutomaticRepairs(undefined)).toEqual({
      on: false,
      note: "This version of GoatCitadel only watches: it doesn't repair anything.",
    });
    expect(presentAutomaticRepairs(base).note).toBe("Off. GoatCitadel only watches and lists what looks stuck.");
    expect(presentAutomaticRepairs({ ...base, enabled: true, blockedBy: undefined })).toEqual({
      on: true,
      note: "On. A run that stopped after a temporary failure is retried once, at most 5 repairs an hour.",
    });
    expect(presentAutomaticRepairs({ ...base, blockedBy: "remote_hardened" }).note).toContain(
      "hardened remote profile",
    );
    expect(presentAutomaticRepairs({ ...base, blockedBy: "hourly_cap", attemptsLastHour: 5, maxPerHour: 1 }).note).toBe(
      "Paused. 5 repair attempts started in the last hour. The hourly limit is 1.",
    );
    expect(presentAutomaticRepairs({ ...base, enabled: true, blockedBy: undefined, maxPerRun: 2 }).note).toBe(
      "On. A run that stopped after a temporary failure is retried up to 2 times, at most 5 repairs an hour.",
    );
    expect(presentAutomaticRepairs({ ...base, blockedBy: "history_unknown" }).note).toContain(
      "couldn't read back how many repairs ran",
    );
  });

  it("reads a snapshot from an older version that has no repair fields", () => {
    const old = snapshot();
    delete (old as Partial<RuntimeRepairSweepSnapshot>).automatic;
    delete (old as Partial<RuntimeRepairSweepSnapshot>).settingsProblems;
    const page = buildRepairsPage(old);
    expect(page.automatic.on).toBe(false);
    expect(page.settingsProblems).toEqual([]);
  });

  it("links a run finding to the run, with the run id escaped", () => {
    expect(presentRepairFinding(finding())).toMatchObject({
      link: { href: "/work/runs/run%2F1", label: "Open run" },
      badge: { label: "Can be retried automatically" },
      detail: "Answered 12 min ago · seen 3 times",
    });
  });

  it("links an approval finding to the approval", () => {
    const presented = presentRepairFinding(
      finding({
        detectorId: "approval.no-inbox",
        subject: { approvalId: "a 1" },
        proposedTier: "report",
        facts: { approvalKind: "tool.invoke", minutesPending: 130 },
        seenCount: 1,
      }),
    );
    expect(presented.link).toEqual({ href: "/inbox?approvalId=a%201", label: "Review approval" });
    expect(presented.badge.label).toBe("Needs you");
    expect(presented.detail).toBe("Waiting 2 h 10 min");
  });

  it("keeps raw values out of the visible text and puts them in technical details", () => {
    const presented = presentRepairFinding(
      finding({
        detectorId: "durable.dead-letter",
        subject: { runId: "run-9", deadLetterId: "dead-1" },
        proposedTier: "proposed",
        facts: { transient: false, reason: "Workflow payload failed validation." },
      }),
    );
    expect(presented.badge.label).toBe("Needs your decision");
    expect(presented.detail).not.toContain("validation");
    expect(presented.technical).toEqual([
      ["Check", "durable.dead-letter"],
      ["Run", "run-9"],
      ["Dead letter", "dead-1"],
      ["Recorded reason", "Workflow payload failed validation."],
    ]);
  });

  it("offers no link when the finding names nothing it can open", () => {
    expect(presentRepairFinding(finding({ subject: {} })).link).toBeNull();
  });

  it("describes each check in plain words, including partial and failed reads", () => {
    expect(
      presentRepairCheck({ detectorId: "durable.dead-letter", lastRunAt: "2026-11-27T12:00:00.000Z", truncated: true }),
    ).toEqual({
      label: "Runs that stopped for good",
      note: "Only the newest ones were checked",
      failed: false,
      complete: false,
    });
    expect(
      presentRepairCheck({
        detectorId: "approval.expiry-lagging",
        lastRunAt: "2026-11-27T12:00:00.000Z",
        truncated: false,
        lastError: "connection refused",
      }),
    ).toEqual({
      label: "Approvals past their expiry",
      note: "Couldn't check this time",
      failed: true,
      complete: false,
    });
    expect(presentRepairCheck({ detectorId: "approval.no-inbox", truncated: false })).toEqual({
      label: "Approvals no Inbox shows",
      note: "Not checked yet",
      failed: false,
      complete: false,
    });
  });
});
