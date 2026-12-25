import type { ApprovalRequest } from "@goatcitadel/contracts";
import type { ApprovalEvidenceModel, ApprovalTargetEntry } from "./approval-generic-evidence.js";

const DEVICE_TYPES: ReadonlyMap<unknown, string> = new Map([
  ["mobile", "Phone"],
  ["tablet", "Tablet"],
  ["desktop", "Desktop"],
  ["browser", "Browser"],
]);

const LOOPBACK = /^(?:(?:::ffff:)?127(?:\.\d{1,3}){3}|::1)$/iu;

/**
 * The address is the one the Gateway's socket saw, so behind a reverse proxy or tunnel it is the proxy's: a loopback
 * one says nothing about the device. Forwarded-for headers are not used, because any client can write them.
 */
function connectionAddress(address: string | undefined): string {
  if (!address) return "Not recorded";
  return LOOPBACK.test(address)
    ? `This computer (${address}). The device's own address is not known: a proxy or tunnel on this computer may have passed the request on.`
    : `${address}. Behind a proxy or tunnel, this is the proxy's address and not the device's.`;
}

/** What the operator needs to recognise a device asking to connect. Everything the device says about itself is its own. */
export function deviceAccessApprovalEvidence(approval: ApprovalRequest): ApprovalEvidenceModel {
  const preview = (approval.preview ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const entries: ApprovalTargetEntry[] = [
    { label: "Device name", value: text(preview.deviceLabel) ?? "Not given" },
    { label: "Device type", value: DEVICE_TYPES.get(preview.deviceType) ?? "Not given" },
    { label: "Platform", value: text(preview.platform) ?? "Not given" },
    { label: "Connection seen from", value: connectionAddress(text(preview.requestedIp)) },
  ];
  return {
    targets: entries.map((entry) => `${entry.label}: ${entry.value}`),
    targetEntries: entries,
    commands: [],
    changes: [],
    supporting: [
      "The device gave its own name, type and platform. They are not checked, so approve only if you are connecting this device now.",
    ],
    consequence:
      "Approving lets this device use GoatCitadel in every workspace until its access expires or you revoke it in Settings. " +
      "Denying refuses this request.",
  };
}
