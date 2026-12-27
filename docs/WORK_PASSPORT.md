# Work Passport

Status: implemented for Chat: the fields a person chooses, a local check of each new message, and the result in that reply's details.

## Product intent

Work Passport helps an operator notice when an AI-assisted task reaches beyond the workspace baseline they explicitly configured, then makes the appropriate review and evidence posture visible before the work is relied on or acted upon.

It classifies the task, not the person. It is not an occupation classifier, competence score, employee-performance system, legal determination, or replacement for accountable judgment.

## Research basis

OpenAI's 2026 workplace study analyzes more than 800,000 consumer ChatGPT conversations and introduces "task crossover": work conversations may involve activities common in an occupation but outside the user's likely occupational boundary. It reports that 16.8% of work-related messages and 43.5% of occupation-specific messages crossed those boundaries. The paper also states material limits: messages are not completed projects or hours, the sample is not workforce-representative, and the study does not measure output quality, use, time saved, or specialist review. Product implication: crossover can be a useful reflection signal, but it cannot responsibly become a hidden worker score or a claim of competence. Sources: [OpenAI overview](https://openai.com/index/how-ai-is-expanding-what-people-do-at-work/), [full report](https://cdn.openai.com/pdf/work-at-the-frontier-report.pdf).

The domain taxonomy is inspired by task-level occupational analysis, not tied to a person's inferred occupation. O*NET's content model links detailed task statements to broader work activities and provides a useful precedent for task-oriented classification. GoatCitadel v1 uses a small local taxonomy rather than calling O*NET or claiming an exact O*NET mapping. Source: [O*NET overview](https://www.onetcenter.org/overview.html).

The trust design follows NIST AI RMF expectations: define context and task, document knowledge limits and risk tolerance, assign human-oversight roles, and use independent review and testing where risk warrants it. Source: [NIST AI RMF Core](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/).

The interaction design follows the Microsoft human-AI guidelines most relevant here: make capabilities and limits clear, show contextually relevant information, let people correct the system, scope behavior when uncertain, explain why the system acted, and provide granular control. Source: [Guidelines for Human-AI Interaction](https://www.microsoft.com/en-us/research/publication/guidelines-for-human-ai-interaction/).

The feature also adopts the ILO's task-level framing that transformation is generally more likely than complete automation and that continued human input and social dialogue matter. Source: [Generative AI and Jobs: A 2025 Update](https://www.ilo.org/publications/generative-ai-and-jobs-2025-update).

## User experience

The app doesn't use the name "Work Passport"; it speaks of "your work" and "your fields".

1. **Settings › General › Your work** has a short description of what you do (up to 120 characters) and up to eight of the sixteen fields. Each workspace keeps its own. A change applies from the next message.
2. When you send a message, the Gateway checks it on this computer and records the result with the reply.
3. When the message is outside your fields, or partly outside, the model is asked to back up important facts with a source or evidence you can check, and to say what it isn't sure of.
4. That reply's details (Chat details › Message) then show **Your fields**: which fields the message was outside of, what the model was asked to do about it, and a link to change your fields. When the message asks for a decision, advice or an action, and it is outside your fields in finance, healthcare, human resources, legal or security, they also say to have someone who works in that field check the reply before you act on it.

Nothing shows on a reply when the message was inside your fields, or when you chose none. Without a chosen field there is nothing to compare with, and GoatCitadel must not claim that a message crossed a boundary.

**Settings › Advanced › Features › Extra care outside your fields** turns the comparison off. The fields stay saved.

Replies from before 2026-09-25 kept their record in the turn's capability profile. Classic still shows the card for those.

## Data and authority model

### Operator-authored workspace baseline

The baseline is stored as a reserved namespace of facts in the existing workspace-scoped operator profile:

- `work-passport:role`
- `work-passport:domain:<domain>`

Updates are explicit operator actions. The write path preserves facts outside this namespace, runs the memory secret gate, increments the operator-profile revision, and invalidates its frozen-digest cache. GoatCitadel does not learn or silently change this baseline from conversations.

### Task classification

`WorkPassportService` applies bounded local phrase rules to the current task. It returns at most three domain signals and describes their strength as `low`, `medium`, or `high`; it does not expose a pseudo-scientific probability. Reasons are generic matched-cue descriptions and never echo prompt content.

The v1 taxonomy is:

- administration
- customer experience
- data analysis
- design
- engineering
- finance
- healthcare
- human resources
- legal
- marketing
- operations
- procurement
- project management
- research
- sales
- security

### Immutable turn binding

Since the 2026-09-25 profile-free transition, new Chat turns no longer freeze a capability profile. With `chatWorkPassportV1Enabled` (on by default; operators can turn it off), a new operator turn instead classifies its passport once at turn admission and records it as `workPassport` in the turn's immutable feature references (`ChatTurnFeatureReferences`). Durable replay reuses that record and never reclassifies, so a later baseline change does not alter an admitted turn. A passport-only admission does not need a provider route. The reply's details read this record back through the route below; the read checks that the record still matches the one the turn was admitted with, and refuses it otherwise.

For historical profile-bound turns, the record is stored at `ChatTurnCapabilityProfileSelection.workPassport`. The existing capability-profile canonical JSON, section hashes, preflight fingerprint, insert-only persistence, and verification cover it. Adding the optional selection field requires no database migration because the repository already stores and verifies the complete profile JSON.

The model receives a concise server-owned instruction containing boundary, consequence, review posture, action posture, and evidence requirements. A `cross_domain` or `mixed` task adds "Back up important facts with a source or evidence the reader can check." to those requirements. The instruction explicitly says that the passport is advisory and that review must not be represented as completed without evidence.

## API

All routes are operator-scoped. The two baseline routes first verify that the workspace exists.

### Read baseline

`GET /api/v1/work-passport/baseline?workspaceId=<id>`

Response:

```json
{
  "workspaceId": "workspace-id",
  "baseline": {
    "configured": true,
    "roleLabel": "Product engineer",
    "primaryDomains": ["engineering", "design"],
    "revision": 4
  }
}
```

### Replace baseline

`PUT /api/v1/work-passport/baseline`

```json
{
  "workspaceId": "workspace-id",
  "roleLabel": "Product engineer",
  "primaryDomains": ["engineering", "design"]
}
```

An empty role and domain list clears the baseline. Domains outside the finite taxonomy fail validation. A description that looks like a password or key is refused, and nothing is saved.

`expectedBaseline` is optional: the `roleLabel` and `primaryDomains` that the caller last read as saved. When something else is saved by now, the answer is 409 and nothing is replaced. The revision isn't compared, because it belongs to the whole operator profile and other facts change it too.

### Read what was recorded with one reply

`GET /api/v1/chat/sessions/<session-id>/turns/<turn-id>/work-passport?workspaceId=<id>`

Response:

```json
{
  "sessionId": "session-id",
  "turnId": "turn-id",
  "workspaceId": "workspace-id",
  "workPassport": null
}
```

`workPassport` is the recorded passport, or `null` when the reply has none: the feature was off, or the reply is older than this record. A reply that belongs to another conversation or workspace is not found. The record holds field names and the workspace's own description, never message text.

## Consequence and review policy

- Low consequence with no crossover signal: self-check.
- Moderate consequence, sensitive subject matter, cross-domain, or mixed work: independent review.
- Consequential action or advice in finance, healthcare, HR, legal, or security: accountable domain-expert review.
- Explicit external-action language: `approval_before_external_action`.

This policy is additive. It does not grant tools, activate capabilities, weaken deny-wins policy, bypass approvals, expand path or network allowlists, or claim that a review occurred. Existing Gateway policy and approval owners remain authoritative.

## Privacy and misuse boundaries

Work Passport must not provide:

- inferred occupations or inferred employee seniority
- individual or team productivity rankings
- manager dashboards comparing crossover rates
- automatic hiring, promotion, compensation, discipline, or termination recommendations
- silent baseline updates from chat history
- a claim that frequent crossover means higher capability

The role label is optional, bounded, secret-checked, and workspace-scoped. Task text is not duplicated into the baseline or Work Passport reasons.

## Failure and uncertainty behavior

- No domain signal: `generic_or_unclear`, with a self-check requirement.
- No baseline: `baseline_not_configured`; do not claim crossover.
- Multiple signals spanning the baseline: `mixed`.
- Baseline update failure: keep what was saved before, keep what was typed, and show an error.
- Baseline changed somewhere else since it was read: nothing is saved, what was typed stays, and Settings asks before it replaces the newer entries.
- Baseline update success: the next message is compared with the new fields. Earlier replies keep their record.
- The record of a reply can't be read: the rest of its details still show, without the fields.
- Persisted malformed passport: capability-profile verification fails closed.
- Legacy profiles without a passport: remain readable as legacy-compatible capability profiles.

## Validation and rollout

Current focused proof:

- classification, baseline replacement, high-stakes review, and namespace preservation tests
- operator-scoped route and taxonomy validation tests
- capability-profile resolver, persistence, and operator-profile regression tests
- Mission Control typecheck and Work Passport rendering test

Before treating this as a release-level governance control:

1. Add a curated evaluation set covering ambiguous, multi-domain, and adversarial phrasing.
2. Have representative operators test whether cards are understandable and corrections are easy.
3. Measure correction rate, review-posture acceptance, false-positive/false-negative reports, and time-to-understand.
4. Add accessibility and browser proof for keyboard-only baseline editing and mobile disclosure.
5. Add a named end-to-end proof that updates a baseline, refreshes preflight, sends a turn, and verifies the persisted passport hash.

Success is not a high crossover rate. Success is that people correctly understand the task boundary, correct bad classifications or baselines, obtain review when needed, and can inspect the exact contract that governed a turn.

## Known v1 limitations

- English phrase rules only.
- The finite taxonomy is intentionally broad and will miss specialized domains.
- Classification uses the current user task, not attached document content.
- Requirements guide the response but do not create a separate blocking approval type.
- Routed source context currently retains its existing direct-route and subagent-off constraints.
- A deterministic classifier is auditable but less semantically flexible than a governed model-assisted classifier; any future model-assisted version must remain correctable, privacy-bounded, versioned, evaluated, and frozen into the profile.
