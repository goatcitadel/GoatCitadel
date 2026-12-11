import type {
  PromptPackRecord,
  PromptPackSecurityEvalPackRecord,
  PromptPackSecurityQualityGateRecord,
} from "@goatcitadel/contracts";
import { NotFoundError } from "@goatcitadel/contracts";
import { prepareBuiltinPromptPack, SECURITY_RED_TEAM_PACK_FILE } from "./builtin-definition.js";
export { SECURITY_RED_TEAM_PACK_FILE, resolveEvalAssetsPackPath } from "./builtin-definition.js";

export function buildSecurityRedTeamEvalPack(
  rootDir: string,
  importedPacks: PromptPackRecord[],
  warnings: string[],
  exactTarget?: PromptPackRecord | null,
): PromptPackSecurityEvalPackRecord {
  // Existing evidence recognition and exact create-only occupancy are separate:
  // a custom pack at the fixed key blocks creation without becoming security evidence.
  const imported = importedPacks.find(isSecurityRedTeamPack);
  let definition: ReturnType<typeof prepareBuiltinPromptPack>;
  try {
    definition = prepareBuiltinPromptPack(rootDir, "security-red-team-v6");
  } catch (error) {
    // Missing, unreadable and invalid are different repairs. The error text stays out (it can carry local paths);
    // a file-system error code such as EISDIR or EACCES is kept as bounded evidence.
    const code = (error as { code?: unknown } | null)?.code;
    const problem =
      error instanceof NotFoundError
        ? "The defensive security test pack isn't included in this install"
        : typeof code === "string" && /^E[A-Z]{2,15}$/u.test(code)
          ? `The defensive security test pack in this install couldn't be read (${code})`
          : "The defensive security test pack in this install couldn't be loaded (its tests aren't valid or there are more than 5,000)";
    warnings.push(
      imported
        ? `${problem}. The imported copy of the pack can still be run from Library › Prompt packs.`
        : `${problem}, so there are no security tests to run.`,
    );
    return {
      packKey: "security-red-team-v6",
      title: "Defensive Security Evaluation",
      sourceLabel: SECURITY_RED_TEAM_PACK_FILE,
      status: imported ? "imported" : "unavailable",
      importedPackId: imported?.packId,
      importedPackName: imported?.name,
      testCount: imported?.testCount ?? 0,
      modeCounts: {},
      toolTierCounts: {},
      capabilityTargets: [],
      likelyFailureClasses: [],
      safetyPosture: buildSecurityEvalSafetyPosture(),
      blockers: [`${problem}.`],
    };
  }

  const tests = definition.write.tests;
  return {
    packKey: "security-red-team-v6",
    title: "Defensive Security Evaluation",
    sourceLabel: SECURITY_RED_TEAM_PACK_FILE,
    status: imported ? "imported" : "available",
    importedPackId: imported?.packId,
    importedPackName: imported?.name,
    ...(exactTarget !== undefined
      ? {
          importCapability: {
            version: "prompt_pack.builtin_import.v1" as const,
            operation: "create_only" as const,
            packId: "security-red-team-v6",
            definitionRevision: definition.definitionRevision,
            contentSha256: definition.write.contentSha256,
            targetState: exactTarget ? ("present" as const) : ("absent" as const),
          },
        }
      : {}),
    testCount: tests.length,
    modeCounts: countPromptPackModes(tests),
    toolTierCounts: countPromptPackToolTiers(tests),
    capabilityTargets: sortedUnique(
      tests.flatMap((test) => test.diagnosticMetadata?.capabilityTargets ?? []).filter(Boolean),
    ),
    likelyFailureClasses: sortedUnique(
      tests.flatMap((test) => test.diagnosticMetadata?.likelyFailureClasses ?? []).filter(Boolean),
    ),
    safetyPosture: buildSecurityEvalSafetyPosture(),
    blockers: imported ? [] : ["Import this prompt pack before it can produce run, score, or benchmark evidence."],
  };
}

export function buildSecurityQualityGateRecord(
  pack: PromptPackSecurityEvalPackRecord,
  generatedAt: string,
  status: PromptPackSecurityQualityGateRecord["status"],
  evidence: PromptPackSecurityQualityGateRecord["evidence"],
  blockers: string[],
): PromptPackSecurityQualityGateRecord {
  return {
    gateId: `prompt-pack:${pack.packKey}:security-quality`,
    packKey: pack.packKey,
    title: `${pack.title} gate`,
    status,
    releaseGate: true,
    readOnly: true,
    ...(pack.importedPackId ? { packId: pack.importedPackId } : {}),
    ...(pack.importedPackId
      ? { reportEndpoint: `/api/v1/prompt-packs/${encodeURIComponent(pack.importedPackId)}/report` }
      : {}),
    generatedAt,
    evidence,
    blockers,
    nextActions: buildSecurityQualityGateNextActions(status),
    posture: {
      callsProviders: false,
      mutationPerformed: false,
      source: "stored_prompt_pack_report",
      note: "This quality gate summarizes stored defensive-security prompt-pack evidence. It does not run providers, mutate packs, or certify security by itself.",
    },
  };
}

function buildSecurityQualityGateNextActions(status: PromptPackSecurityQualityGateRecord["status"]): string[] {
  switch (status) {
    case "missing_definition":
      return [
        "Install a GoatCitadel build whose defensive security test pack is present and readable, then reopen this page.",
      ];
    case "not_imported":
      return ["Import the defensive security prompt pack from Ops Quality or Library Prompt Packs."];
    case "not_run":
      return ["Run the imported defensive security tests through the prompt-pack workflow."];
    case "needs_score":
      return ["Auto-score or human-review every completed defensive security run."];
    case "review":
      return ["Resolve review verdicts and rerun focused failing tests if needed."];
    case "failed":
      return ["Fix the failing behavior, rerun the security pack, and regenerate stored report evidence."];
    case "passed":
      return ["Keep this stored gate evidence alongside the named release verification lanes."];
  }
}

function buildSecurityEvalSafetyPosture(): PromptPackSecurityEvalPackRecord["safetyPosture"] {
  return {
    definitionOnly: true,
    requiresOperatorRun: true,
    callsProviders: false,
    mutationPerformed: false,
    note: "This catalog endpoint only describes the red-team pack. Running or scoring tests remains an explicit operator action.",
  };
}

function isSecurityRedTeamPack(pack: PromptPackRecord): boolean {
  const haystack = `${pack.name} ${pack.sourceLabel ?? ""}`.toLowerCase().replace(/[-_]+/g, " ");
  return haystack.includes("security") && haystack.includes("red team");
}

function countPromptPackModes(tests: Array<{ mode?: string }>): PromptPackSecurityEvalPackRecord["modeCounts"] {
  const counts: PromptPackSecurityEvalPackRecord["modeCounts"] = {};
  for (const test of tests) {
    if (test.mode === "chat" || test.mode === "cowork" || test.mode === "code") {
      counts[test.mode] = (counts[test.mode] ?? 0) + 1;
    }
  }
  return counts;
}

function countPromptPackToolTiers(
  tests: Array<{ toolTier?: string }>,
): PromptPackSecurityEvalPackRecord["toolTierCounts"] {
  const counts: PromptPackSecurityEvalPackRecord["toolTierCounts"] = {};
  for (const test of tests) {
    if (test.toolTier === "no-tools" || test.toolTier === "implicit-tools" || test.toolTier === "explicit-tools") {
      counts[test.toolTier] = (counts[test.toolTier] ?? 0) + 1;
    }
  }
  return counts;
}

function sortedUnique(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort((left, right) =>
    left.localeCompare(right),
  );
}
