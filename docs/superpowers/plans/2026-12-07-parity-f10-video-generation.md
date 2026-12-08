# F10 Task 10.3 Video Generation Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans and the checkbox steps below.

**Goal** — Submit a selected video backend through a durable Chat job, retrieve its status after a restart, and deliver the result as a bounded attachment or an authenticated Cockpit link.

**Spec** — 1.0 parity program, F10 Task 10.3. Continue on `codex/parity-f10-image-video-generation`. Use low-priority focused Vitest and leave the main checkout and other workstreams alone. Task 10.4 owns operator selection and approval. Until those are wired, no public caller or model can submit a paid job.

## Provider boundary

- [ ] Write provider fixture tests that exercise Google Veo submit and operation status, fal queue status and result, and OpenRouter video job status. Assert fixed API origins, validated operation IDs, rejected unsupported models and no request to a provider-supplied polling URL.
- [ ] Run `pnpm --filter @goatcitadel/gateway exec vitest run src/services/media-generation/video-providers.test.ts --maxWorkers=2` from `apps/gateway` and confirm the new registry is missing.
- [ ] Define VideoGenerationRequest, VideoGenerationResponse and VideoGenerationEvidence in contracts, plus the video_generation model usage kind. Use capability descriptors and normalized pending/completed/failed results in video-providers.ts. Give it an injected transport. Use LlmService's existing secret and usage owners for the actual dispatch. Treat result locators as internal data and reconstruct authenticated provider routes where supported.
- [ ] Rerun the provider fixtures and the image registry regressions.

## Durable job and status

- [ ] Write a workflow test that submits once, persists the normalized provider operation ID before polling, interrupts the run, creates a new executor over the same durable store, and resumes polling without another submit. Also cover a crash after marking submit in flight and before saving the external ID. That case needs an unknown outcome and no automatic resubmission.
- [ ] Add the video workflow to the existing durable workflow registry. Bind workspace, session and tool-run identity. Use durable checkpoints and the existing lease owner for transitions, and cancellation-aware delay for pending results. Keep the provider ID and operation ID in the checkpoint, with no key or result URL. Limit job lifetime. A status lookup reads durable state without a remote request and refuses another session's job.
- [ ] Add the shipped-on feature flag and register the tool schema. Catalog availability and dispatch both require a server-owned operator selection. Leave chargeable execution inaccessible until Task 10.4 supplies selection and approval. Exercise the restart and ambiguous-submit cases against durable SQLite and cover existing PostgreSQL workflow persistence without adding tables.

## Attachment and channel delivery

- [ ] Add streamed attachment tests for a configured video ceiling, an oversized ordinary attachment and media that fails content validation. Keep the non-video limit at 20 MiB and default the video limit to 256 MiB.
- [ ] Route bounded streamed video results through the existing attachment owner. Store the canonical attachment ID, hash and byte count in durable evidence. Reuse the existing file jail and staging cleanup. A job cannot report completion before attachment storage succeeds.
- [ ] Add a channel test that reads attachment metadata first, selects the transport's supported byte cap, and sends a Cockpit link when the video exceeds that cap. Assert the bytes reader never runs for an oversized video. Build the link from trusted runtime location and the scoped Chat session, and preserve the normal channel approval path.
- [ ] Run the focused provider, attachment, channel and durable recovery suites. Rebuild changed contracts and policy-engine, then run lint, architecture metrics, docs checks and git diff --check.

## References

- [OpenRouter video submission](https://openrouter.ai/docs/api/api-reference/video-generation/create-videos) and [status](https://openrouter.ai/docs/api/api-reference/video-generation/get-videos)
- [fal queue status](https://fal.ai/docs/api-reference/inference-api/queue/status) and [result](https://fal.ai/docs/api-reference/inference-api/queue/result)
- [Google Video generation](https://ai.google.dev/gemini-api/docs/video)
- Upstream clones are read-only. The provider wire fixtures follow the API references. If code is adapted from the pinned OpenClaw or Hermes sources, attach the MIT notice and file attribution required by the program plan.
