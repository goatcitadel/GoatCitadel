import type { A2UIProofLaneDraft, FollowOnParityReport, FollowOnProofLaneStepRecord } from "@goatcitadel/contracts";
import { GATEWAY_FOLLOW_ON_PROOF_LANE_SPECS } from "./follow-on-proof-lane-metadata.js";
import {
  buildProofLaneArtifactPath,
  formatProofLaneMarkdownHeader,
  formatProofLaneStepsSection,
  mergeProofLaneBlockingIssues,
} from "./proof-lane-helpers.js";

const A2UI_PROOF_LANE = GATEWAY_FOLLOW_ON_PROOF_LANE_SPECS.a2ui;

export function buildA2UIProofLaneDraft(report: FollowOnParityReport): A2UIProofLaneDraft {
  const generatedAt = new Date().toISOString();
  const contract = report.canvas.contract;
  const canvasCatalogReady = Boolean(
    report.canvas.automationCatalog &&
    report.canvas.automationCatalog.maturity !== "planned" &&
    report.canvas.automationCatalog.maturity !== "disabled",
  );
  const missionControlReady = (contract?.scopes.includes("ui_canvas") ?? false) && canvasCatalogReady;
  const companionDeclared = report.canvas.platformTargets.length > 0;
  const steps: FollowOnProofLaneStepRecord[] = [
    {
      stepId: "preflight",
      title: "Check Canvas availability",
      status: contract ? "ready" : "blocked",
      instructions: contract
        ? "Confirm both Canvas feature switches and the availability of canvas.show in Chat."
        : "Resolve missing Canvas readiness metadata before recording proof.",
      evidenceHint:
        "Capture the System-page contract summary, parity summary, and current canvas/companion target list.",
    },
    {
      stepId: "mission-control",
      title: "Exercise Canvas widgets in Chat",
      status: missionControlReady ? "ready" : "blocked",
      instructions: missionControlReady
        ? "Render a report and an HTML widget in Chat. Verify reload, pin and unpin, draft-only follow-ups, and the blocked HTML state."
        : !canvasCatalogReady
          ? "Canvas + A2UI is still marked below an operator-ready catalog maturity, so the Mission Control proof lane should stay blocked."
          : "Mission Control canvas scope is not currently resolved in the contract.",
      evidenceHint: "Capture desktop and phone evidence in Light and Dark and attach the Canvas Playwright result.",
    },
    {
      stepId: "boundary",
      title: "Record browser and platform boundaries",
      status: companionDeclared ? "ready" : "blocked",
      instructions: companionDeclared
        ? "Record browser isolation, residual WebRTC egress risk, and each platform that was actually exercised."
        : "No companion platform targets are listed. Record the Cockpit and Windows results independently.",
      evidenceHint:
        "Attach browser and Windows navigation evidence. Historical companion evidence does not certify Chat widgets.",
    },
    {
      stepId: "bundle",
      title: "Complete the Canvas proof bundle",
      status: contract && missionControlReady ? "ready" : "blocked",
      instructions: `Fill ${A2UI_PROOF_LANE.templatePath} using ${A2UI_PROOF_LANE.checklistPath}.`,
      evidenceHint:
        "Attach System-page notes, canvas screenshots, operator notes, and any blocked companion-session expectations.",
    },
  ];

  const blockingIssues = mergeProofLaneBlockingIssues(report.canvas.blockingIssues, steps);
  const summary =
    contract && missionControlReady
      ? "Canvas is ready for the Chat widget verification checklist."
      : "Canvas proof is blocked until the runtime metadata and operator catalog are available.";

  return {
    generatedAt,
    deploymentProfile: report.deploymentProfile,
    authMode: report.authMode,
    summary,
    checklistPath: A2UI_PROOF_LANE.checklistPath,
    templatePath: A2UI_PROOF_LANE.templatePath,
    blockingIssues,
    steps,
    markdown: buildA2UIProofLaneMarkdown(report, generatedAt, summary, steps),
  };
}

export function buildA2UIProofLaneArtifactPath(draft: A2UIProofLaneDraft): string {
  return buildProofLaneArtifactPath({
    spec: A2UI_PROOF_LANE,
    generatedAt: draft.generatedAt,
    deploymentProfile: draft.deploymentProfile,
    slug: "a2ui-proof-bundle",
  });
}

function buildA2UIProofLaneMarkdown(
  report: FollowOnParityReport,
  generatedAt: string,
  summary: string,
  steps: FollowOnProofLaneStepRecord[],
): string {
  const contract = report.canvas.contract;
  return [
    ...formatProofLaneMarkdownHeader({
      title: "Canvas Proof Bundle Draft",
      generatedAt,
      deploymentProfile: report.deploymentProfile,
      authMode: report.authMode,
      spec: A2UI_PROOF_LANE,
      summary,
    }),
    "## Live Runtime Snapshot",
    `- Contract: ${contract?.contractId ?? "missing"}`,
    `- Operator surface: ${contract?.operatorSurface ?? "missing"}`,
    `- Scopes: ${contract?.scopes.join(", ") ?? "missing"}`,
    `- Transports: ${contract?.transports.join(", ") ?? "missing"}`,
    `- Canvas summary: ${report.canvas.paritySummary}`,
    `- Platform targets: ${report.canvas.platformTargets.length}`,
    "",
    ...formatProofLaneStepsSection(steps),
  ].join("\n");
}
