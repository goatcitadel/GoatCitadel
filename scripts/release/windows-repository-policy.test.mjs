import assert from "node:assert/strict";
import { test } from "node:test";
import { plan, validate } from "./windows-repository-policy.mjs";
const current = {
  name: "Protect Main",
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
  bypass_actors: [{ actor_type: "OrganizationAdmin", bypass_mode: "always" }],
  rules: [
    {
      type: "code_scanning",
      parameters: { code_scanning_tools: [{ tool: "CodeQL", security_alerts_threshold: "medium_or_higher" }] },
    },
    ...["code_quality", "deletion", "non_fast_forward"].map((type) => ({ type })),
    { type: "pull_request", parameters: { required_approving_review_count: 1 } },
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: ["fast", "lint", "release-proof-result", "Code Mode Sandbox Canary"].map((context) => ({
          context,
        })),
      },
    },
  ],
};
test("the exception applies only to independent review", () => {
  const { protection, review, scanning } = plan(current, { languages: ["actions", "c-cpp"] }, 123);
  validate([protection, review], scanning, 123);
  assert.throws(() => validate([current, review], scanning, 123));
  assert.throws(() => validate([protection, review], { ...scanning, languages: ["actions", "c-cpp"] }, 123));
  assert.throws(() => validate([protection, review], scanning, 999));
  protection.rules.find((r) => r.type === "required_status_checks").parameters.required_status_checks.pop();
  assert.throws(() => validate([protection, review], scanning, 123));
});
