import type { ReviewReadinessLane, ReviewReadinessSummary } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";

const LANE_STATUS: Readonly<Record<ReviewReadinessLane["status"], StatusPresentation>> = {
  current: { label: "Current", tone: "done" },
  stale: { label: "Stale", tone: "waiting" },
  missing: { label: "Missing", tone: "neutral" },
};

/** "verify:surface:regression" → "Surface regression"; the script name itself stays in technical details. */
function plainName(value: string): string {
  const words = value
    .replace(/^verify:/, "")
    .split(/[:_\-\s]+/)
    .filter(Boolean)
    .join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Check";
}

const BUILD_KIND: Readonly<Record<ReviewReadinessSummary["runtimeIdentity"]["kind"], string>> = {
  development: "development build",
  source: "source checkout",
  packaged: "packaged build",
};

/**
 * What `release.verified` covers: the signed certificate, its required checks and the
 * installed files. Release-candidate acceptance is outside it, so the copy says so.
 */
const CERTIFICATE_SCOPE =
  "Checks the signed release certificate, its required checks and the installed files. " +
  "Install, upgrade and live acceptance aren't part of this check.";
const NO_CERTIFICATE_SCOPE = "This build has no signed release certificate.";

/** Release and review readiness in operator words: a status, its scope, blockers and review checks. */
export function releaseReadinessSummary(summary: ReviewReadinessSummary): {
  status: StatusPresentation;
  scope: string;
  sentence: string;
  blockers: { key: string; title: string; detail: string }[];
  checks: { key: string; title: string; status: StatusPresentation }[];
} {
  const identity = summary.runtimeIdentity;
  const release = identity.release;
  const certified = release.certificateState !== "absent";
  const status: StatusPresentation = release.verified
    ? { label: "Certificate and files verified", tone: "done" }
    : certified
      ? { label: "Certificate blocked", tone: "failed" }
      : { label: "Not certified", tone: "neutral" };
  const proof = release.requiredProof;
  const sentence =
    `Version ${identity.version}, ${BUILD_KIND[identity.kind] ?? "build"}. ` +
    `${proof.passed} of ${plural(proof.total, "required check")} passed; ` +
    `${plural(summary.openFindings, "open review finding")}.`;
  return {
    status,
    scope: certified ? CERTIFICATE_SCOPE : NO_CERTIFICATE_SCOPE,
    sentence,
    blockers: release.reasonCodes.map((code, index) => ({
      key: `${index}:${code}`,
      title: plainName(code),
      detail: release.reasons[index] ?? "No further detail was reported.",
    })),
    checks: summary.lanes.map((lane) => ({
      key: lane.lane,
      title: plainName(lane.lane),
      status: LANE_STATUS[lane.status] ?? { label: "Unknown", tone: "neutral" },
    })),
  };
}
