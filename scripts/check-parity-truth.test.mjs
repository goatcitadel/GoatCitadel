import assert from "node:assert/strict";
import test from "node:test";
import { findParityTruthViolations } from "./check-parity-truth.mjs";

const catalog = `
export const INTEGRATION_CATALOG: IntegrationCatalogEntry[] = [
  entry("channel", "work-chat", "Work Chat", "Work messages", "beta", [], []),
  entry(
    "device",
    "companion",
    "Phone Companion",
    // This comment does not change the position of the maturity argument.
    "Planned display",
    "planned",
    [],
    [],
  ),
  entry("channel", "local", "Local Chat", "Local messages", "native", [], []),
];`;

test("reports beta and planned catalog entries claimed complete in an HX requirement", () => {
  const parity = [
    "| ID | Requirement | Owner | Status | Acceptance evidence |",
    "|---|---|---|---|---|",
    "| `HX-001` | Support Work Chat. | Chat | `complete` | Evidence. |",
    "| `HX-002` | Support `device.companion`. | Devices | `complete` | Evidence. |",
  ].join("\n");

  assert.deepEqual(findParityTruthViolations(catalog, parity), [
    { rowId: "HX-001", catalogId: "channel.work-chat", maturity: "beta" },
    { rowId: "HX-002", catalogId: "device.companion", maturity: "planned" },
  ]);
});

test("accepts accurate status, longer identifiers, and references confined to evidence", () => {
  const parity = [
    "| ID | Requirement | Upstream driver | GoatCitadel owner | Status | Acceptance evidence |",
    "|---|---|---|---|---|---|",
    "| `HX-003` | Support `channel.work-chat`. | Upstream | Chat | `in_progress` | Evidence. |",
    "| `HX-004` | Support Local Chat. | Upstream | Chat | `complete` | Compared against Phone Companion. |",
    "| `HX-005` | Support `device.companion-pro`. | Upstream | Devices | `complete` | Evidence. |",
  ].join("\r\n");

  assert.deepEqual(findParityTruthViolations(catalog, parity), []);
});
