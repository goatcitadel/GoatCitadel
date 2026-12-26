import assert from "node:assert/strict";
import { test } from "node:test";
import { assertMemorySearchStatusLine, projectLocalAiAuditDiagnostic } from "./cockpit-local-ai-proof.mjs";
test("memory search must show the Gateway's match mode and nothing contradicting it", () => {
  assertMemorySearchStatusLine({ status: { matchMode: "word_match_only", reason: "off" }, text: "Memory search\nWord match only\nSearch by meaning is turned off." });
  assertMemorySearchStatusLine({ status: { matchMode: "meaning" }, text: "Memory search\nFinds memories by meaning" });
  assert.throws(() => assertMemorySearchStatusLine({ status: { matchMode: "meaning" }, text: "Word match only" }));
  assert.throws(() => assertMemorySearchStatusLine({ status: { matchMode: "word_match_only" }, text: "Word match only Finds memories by meaning" }));
  assert.throws(() => assertMemorySearchStatusLine({ status: { matchMode: "word_match_only", reason: "off" }, text: "Word match only" }));
  assert.throws(() => assertMemorySearchStatusLine({ status: {}, text: "Word match only" }));
});
test("the memory search capture is a known audit stage", () => {
  assert.equal(projectLocalAiAuditDiagnostic({ stage: "memory-search", violations: [] }).diagnosticGap, false);
  assert.equal(projectLocalAiAuditDiagnostic({ stage: "memory", violations: [] }).diagnosticGap, true);
});
