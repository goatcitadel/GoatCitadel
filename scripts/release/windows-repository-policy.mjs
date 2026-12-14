// Read only. Print the proposed rulesets for review or validate the live repository.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const required = ["Code Mode Sandbox Canary", "fast", "lint", "release-proof-result"];
const languages = ["actions", "c-cpp", "javascript-typescript", "csharp"];
const find = (rules, type) => rules.find((r) => r.type === type);
export function plan(current, setup, team) {
  assert.equal(current.enforcement, "active");
  assert.equal(current.target, "branch");
  assert.ok(Number.isSafeInteger(team) && team > 0, "Specify the single-maintainer team ID");
  const { rules, conditions } = current;
  assert.ok(conditions.ref_name.include.some((ref) => ["refs/heads/main", "~DEFAULT_BRANCH"].includes(ref)));
  const review = find(rules, "pull_request");
  assert.ok(review.parameters.required_approving_review_count >= 1);
  const common = { conditions, target: "branch", enforcement: "active" };
  const checks = structuredClone(rules.filter((rule) => rule !== review));
  const status = find(checks, "required_status_checks").parameters;
  for (const context of required) {
    const check = status.required_status_checks.find((c) => c.context === context);
    assert.ok(check, "Missing check " + context);
    check.integration_id ??= 15368;
  }
  status.strict_required_status_checks_policy = true;
  return {
    protection: {
      ...common,
      name: current.name,
      bypass_actors: [],
      rules: [
        ...checks,
        {
          type: "pull_request",
          parameters: {
            ...review.parameters,
            required_approving_review_count: 0,
            require_extra_approval_for_unattributed_changes: false,
            require_last_push_approval: false,
          },
        },
      ],
    },
    review: {
      ...common,
      name: "Main independent review",
      bypass_actors: [{ actor_type: "Team", actor_id: team, bypass_mode: "pull_request" }],
      rules: [{ type: "pull_request", parameters: { ...review.parameters, dismiss_stale_reviews_on_push: true } }],
    },
    scanning: {
      state: "configured",
      query_suite: setup.query_suite ?? "default",
      languages: [...new Set([...setup.languages, ...languages])],
    },
  };
}
export function validate(active, setup, team) {
  const baseline = active.find((r) => r.name === "Protect Main");
  const review = active.find((r) => r.name === "Main independent review");
  for (const rule of [baseline, review]) {
    assert.equal(rule?.enforcement, "active", "Missing active protection or independent review");
    assert.equal(rule.target, "branch");
    assert.ok(rule.conditions.ref_name.include.some((ref) => ["refs/heads/main", "~DEFAULT_BRANCH"].includes(ref)));
    assert.deepEqual(rule.conditions.ref_name.exclude, []);
  }
  assert.deepEqual(baseline.bypass_actors, [], "Checks must have no bypass actors");
  assert.deepEqual(review.bypass_actors, [{ actor_type: "Team", actor_id: team, bypass_mode: "pull_request" }]);
  assert.equal(review.rules.length, 1);
  assert.ok(find(review.rules, "pull_request").parameters.required_approving_review_count >= 1);
  for (const type of ["pull_request", "code_quality", "deletion", "non_fast_forward", "code_scanning"])
    assert.ok(find(baseline.rules, type), type);
  const status = find(baseline.rules, "required_status_checks").parameters;
  assert.equal(status.strict_required_status_checks_policy, true);
  for (const name of required)
    assert.ok(
      status.required_status_checks.some((r) => r.context === name && r.integration_id === 15368),
      name,
    );
  const scanners = find(baseline.rules, "code_scanning").parameters.code_scanning_tools;
  assert.ok(
    scanners.some((s) => s.tool === "CodeQL" && ["medium_or_higher", "all"].includes(s.security_alerts_threshold)),
  );
  assert.equal(setup.state, "configured");
  for (const lang of languages) assert.ok(setup.languages.includes(lang), lang);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, value] = process.argv.slice(2);
  const team = Number(value);
  assert.ok(Number.isSafeInteger(team) && team > 0, "Use plan or check and the single-maintainer team ID");
  const get = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", "--method", "GET", "repos/goatcitadel/GoatCitadel/" + path], { encoding: "utf8" }),
    );
  const setup = get("code-scanning/default-setup");
  const list = get("rulesets?per_page=100");
  const load = (name) => get("rulesets/" + list.find((r) => r.name === name).id);
  const current = load("Protect Main");
  if (action === "plan") console.log(JSON.stringify(plan(current, setup, team), null, 2));
  else {
    assert.equal(action, "check");
    validate([current, load("Main independent review")], setup, team);
    console.log("Main rules and configured CodeQL languages match. Inspect completed analyses separately.");
  }
}
