import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { buildApprovalRequestReviewEvidenceModel } from "./approval-helpers.js";

const approval = (request: Record<string, unknown>): ApprovalRequest => ({
  approvalId: "approval-1",
  kind: "auth.device_access",
  riskLevel: "danger",
  status: "pending",
  payload: { requestId: "request-1", ...request },
  preview: { title: "Allow new device access", requestId: "request-1", ...request },
  linkage: { correlationId: "corr-1", traceId: "trace-1", durableRunId: "run-1" },
  createdAt: "2026-12-24T00:00:00.000Z",
  expiresAt: "2026-12-24T00:10:00.000Z",
  explanationStatus: "not_requested",
});
const phone = { deviceLabel: "Pixel 8", deviceType: "mobile", platform: "Android" };
const address = (requestedIp?: string) =>
  buildApprovalRequestReviewEvidenceModel(approval({ ...phone, requestedIp }))?.targetEntries?.find(
    (entry) => entry.label === "Connection seen from",
  )?.value;

describe("device access approval evidence", () => {
  it("names the device, its type and platform, and says they are the device's own words", () => {
    const model = buildApprovalRequestReviewEvidenceModel(approval({ ...phone, requestedIp: "192.168.0.24" }));
    expect(model?.targetEntries?.slice(0, 3)).toEqual([
      { label: "Device name", value: "Pixel 8" },
      { label: "Device type", value: "Phone" },
      { label: "Platform", value: "Android" },
    ]);
    expect(model?.supporting.join(" ")).toContain("not checked");
    expect(model?.consequence).toContain("every workspace");
  });

  it.each(["127.0.0.1", "127.8.0.1", "::1", "::ffff:127.0.0.1"])(
    "never presents the loopback address %s as the device's own",
    (loopback) => {
      expect(address(loopback)).toBe(
        `This computer (${loopback}). The device's own address is not known: a proxy or tunnel on this computer may have passed the request on.`,
      );
    },
  );

  it("shows any other address as the last hop, not as proof of where the device is", () => {
    expect(address("192.168.0.24")).toBe(
      "192.168.0.24. Behind a proxy or tunnel, this is the proxy's address and not the device's.",
    );
  });

  it("stays reviewable when the device gave no details", () => {
    const model = buildApprovalRequestReviewEvidenceModel(
      approval({ deviceLabel: "New device", deviceType: "unknown" }),
    );
    expect(model?.targetEntries).toEqual([
      { label: "Device name", value: "New device" },
      { label: "Device type", value: "Not given" },
      { label: "Platform", value: "Not given" },
      { label: "Connection seen from", value: "Not recorded" },
    ]);
  });
});
