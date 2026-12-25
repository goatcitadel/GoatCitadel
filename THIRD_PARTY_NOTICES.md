# Third-Party Notices

GoatCitadel is licensed under the Apache License 2.0 (see `LICENSE`). This file lists third-party content vendored into this repository, with its origin and license. Package dependencies carry their own licenses in `node_modules` and are not listed here.

## impeccable

- Repository: https://github.com/pbakaus/impeccable
- License: Apache License 2.0
- Vendored at commit: `4f956490f0056ae1ff5ea80372cf56e83c001d3c`
- Vendored path: `skills/bundled/impeccable/` (SKILL.md and `reference/*.md` prose only; no launcher, binaries, hooks, or live-mode code)
- Modifications: listed per file in `skills/bundled/impeccable/UPSTREAM.md`; the attribution and modification statement is `skills/bundled/impeccable/NOTICE`.
- Refresh: `node scripts/sync-impeccable.mjs --source <local upstream checkout> --sha <commit>` (never downloads or executes upstream code).
- Detector: `packages/skills/src/design-detector/rules.ts` holds GoatCitadel-authored regex heuristics that approximate a few craft-floor rules by their `rule:` ids; they are not impeccable's rule engine and claim no parity with it.

## OpenClaw skills (himalaya, github)

- Repository: https://github.com/openclaw/openclaw
- License: MIT, Copyright (c) 2026 OpenClaw Foundation
- Adapted at commit: `7559fb21a57`
- Vendored path: `skills/import-packs/himalaya/` and `skills/import-packs/github-cli/` (SKILL.md rewritten for GoatCitadel; `himalaya/references/message-composition.md` copied unchanged)
- Modifications: listed in each pack's `UPSTREAM.md`; each pack carries the upstream `LICENSE`.
- These packs are not loaded as skills. An operator brings one in through Skill Hub review, then installs and activates it through approvals.

## superpowers

- Repository: https://github.com/obra/superpowers
- License: MIT, Copyright (c) 2025 Jesse Vincent
- Adapted at commit: `2ce8aa15d05bd57213e6f746f953aafb7ded7a8b`
- Vendored path: `skills/bundled/debugging/` (from `systematic-debugging` and its technique files), `skills/bundled/receiving-code-review/` (from `receiving-code-review`), and the "Before saying it works" section of `skills/bundled/qa/` (from `verification-before-completion`); each rewritten for GoatCitadel, no scripts, hooks, or plugin manifests
- Modifications: listed in each skill's `UPSTREAM.md`; each skill carries the upstream `LICENSE`.

## Matt Pocock skills

- Repository: https://github.com/mattpocock/skills
- License: MIT, Copyright (c) 2026 Matt Pocock
- Adapted at commit: `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`
- Vendored path: `skills/bundled/debugging/` (from `diagnosing-bugs`), `skills/bundled/tdd/` (from `tdd`), `skills/bundled/grilling/` (from `grilling` and `domain-modeling`), `skills/bundled/codebase-design/` (from `codebase-design`), and the "Writing a GoatCitadel Skill" section of `skills/bundled/agentic-skill-architect/` (from `writing-for-agents`); each rewritten for GoatCitadel, no scripts or hooks
- Modifications: listed in each skill's `UPSTREAM.md`; each skill carries the upstream `LICENSE`.

## Addy Osmani agent-skills

- Repository: https://github.com/addyosmani/agent-skills
- License: MIT, Copyright (c) 2025 Addy Osmani
- Adapted at commit: `8bfcc1f9916f2eea55494d8c1fa7f4bde867dd9e`
- Vendored path: `skills/bundled/secure-coding/` (from `security-and-hardening`), `skills/bundled/source-driven-development/` (from `source-driven-development`), `skills/bundled/spec-driven-development/` (from `spec-driven-development`, explicit-only), and the "Writing a GoatCitadel Skill" section of `skills/bundled/agentic-skill-architect/` (from `context-engineering`); each rewritten for GoatCitadel, no hooks, commands, agents, or evals
- Modifications: listed in each skill's `UPSTREAM.md`; each skill carries the upstream `LICENSE`.

## ponytail

- Repository: https://github.com/DietrichGebert/ponytail
- License: MIT, Copyright (c) 2026 DietrichGebert
- Adapted at commit: `96608e078b2d5ea607c5c3b8b5a54d1c1fba6846`
- Vendored path: `skills/bundled/ponytail/` (SKILL.md rewritten for GoatCitadel from `ponytail` and `ponytail-review`; no hooks, plugins, benchmarks, or other skills)
- Modifications: listed in the skill's `UPSTREAM.md`; the skill carries the upstream `LICENSE`.
- Ships explicit-only: it loads only when the operator names it.

## Hermes Agent MCP catalog (optional-mcps)

- Repository: https://github.com/nousresearch/hermes-agent
- License: MIT, Copyright (c) 2025 Nous Research
- Reviewed at commit: `07ee800dc7`
- Used in: `apps/gateway/src/services/mcp-vendor-server-templates.ts` (server names, descriptions, vendor endpoint URLs and documentation links from `optional-mcps/*/manifest.yaml`; no code)

## OpenClaw code

MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

| GoatCitadel file | Upstream path | Commit | What changed |
| --- | --- | --- | --- |
| `apps/gateway/src/services/canvas-widget-service.ts` | `src/canvas/widget-script-validation.ts` | `0b53e1442b4` | Adapted syntax-before-hosting to bounded classic scripts, immutable generated artifacts, and a widget policy with no external script sources. |
| `apps/mission-control-next/public/canvas-widget-frame.html` | `src/canvas/wrap.ts` | `0b53e1442b4` | Adapted the first-offer private port and browser-activation guard for draft-only Chat prompts. |
| `packages/memory-core/src/mmr.ts` | `extensions/memory-core/src/memory/mmr.ts`, `extensions/memory-core/src/memory/tokenize.ts` | `0b53e1442b4` | Generic candidate shape and an explicit limit; CJK handling reuses GoatCitadel's tokenizer rules. |
| `packages/memory-core/src/temporal-decay.ts` | `extensions/memory-core/src/memory/temporal-decay.ts` | `0b53e1442b4` | Score function only; an `exempt` flag replaces file-path evergreen rules. |
| `packages/memory-core/src/hybrid-score.ts` | `extensions/memory-core/src/memory/hybrid.ts`, `src/agents/memory-search.ts` | `0b53e1442b4` | Keyword rescaling against the best vector score and the hybrid defaults; no path tiers or project ranking. |
| `apps/gateway/src/services/memory-embedding-model-catalog.ts` | `extensions/llama-cpp/src/defaults.ts` | `0b53e1442b4` | Pinned revision, sha256 and size pattern; different models (nomic, bge-small). |
| `apps/gateway/src/services/llama-cpp-embedding-runtime.ts` | `extensions/llama-cpp/src/llama-server-preset.ts` | `0b53e1442b4` | Embedding defaults (`parallel 1`, ctx and ubatch equal) applied to a separate llama-server process with explicit `--pooling`. |
| `apps/gateway/src/services/browser-errands/errand-model-tools.ts`, `apps/gateway/src/services/browser-errands/errand-loop.ts` | `src/agents/tools/computer-tool.ts` | `0b53e1442b4` | Adapted the latest-frame echo and metadata-only unchanged response to GoatCitadel's single-action desktop loop. |
| `apps/gateway/src/services/chat-past-conversation-cue.ts` | `extensions/active-memory/escalation.ts` | `7559fb21a57` | English recall patterns only; a match offers past-chat search instead of running a recall. |
| `apps/gateway/src/services/skill-improvement-review.ts` | `src/skills/workshop/experience-review-prompt.ts` | `7559fb21a57` | Adapted when to change a skill and how little; asks for exact text edits to numbered skills that the Gateway applies itself. |
| `apps/gateway/src/services/gmail-trigger-poller.ts` | `src/hooks/gmail.ts` | `0b53e1442b4` | Adapted the label and optional body intake model to the saved OAuth connection, a durable Gmail history cursor, and metadata-only defaults. |
| `packages/threaded-surface-core/src/chat/voice-talk-noise.ts` | `apps/macos/Sources/OpenClaw/TalkModeRuntime.swift` | `efb26001eef` | Adapted the tracked noise floor with speech measured as a multiple of it; the floor is a low quantile of recent levels instead of a running average. |

## Hermes Agent code

MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

| GoatCitadel file | Upstream path | Commit | What changed |
| --- | --- | --- | --- |
| `apps/mission-control-next/public/canvas-widget-frame.html` | `apps/desktop/src/components/assistant-ui/inline-preview-directive.tsx` | `11e2cf1c76` | Adapted the per-mount token for isolated frame sizing. |
| `packages/memory-core/src/trivial-prompt.ts` | `agent/memory_provider.py` | `11e2cf1c76` | Python regex translated to TypeScript. |
| `packages/threaded-surface-core/src/chat/voice-talk-noise.ts` | `apps/desktop/src/lib/voice-barge-in.ts` | `17dd6f4319` | Adapted the mostly-loud window and the ceiling that keeps speech reachable over loud noise. |
| `packages/threaded-surface-core/src/chat/voice-talk-transcript.ts` | `speech/voice_mode_transcript.py` | `17dd6f4319` | Captions whisper invents, translated to TypeScript, without phrases an operator would say ("thank you", "ok", "bye") and with sound labels dropped. |

## F13 skill import packs

GoatCitadel distributes adapted Markdown instructions from the sources below. Each pack includes its license and an UPSTREAM.md with the source revision, modifications and file hashes. Additional notices travel with the packs that use separately licensed material.

| Vendored path | Pinned source | License |
| --- | --- | --- |
| `skills/import-packs/one-three-one-rule` | [Hermes Agent optional-skills/communication/one-three-one-rule/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/communication/one-three-one-rule/SKILL.md) | MIT |
| `skills/import-packs/decision-questionnaire` | [Hermes Agent optional-skills/productivity/decision-questionnaire/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/productivity/decision-questionnaire/SKILL.md) | MIT |
| `skills/import-packs/creative-ideation` | [Hermes Agent optional-skills/creative/creative-ideation/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/creative/creative-ideation/SKILL.md) | MIT |
| `skills/import-packs/simple-english` | [Hermes Agent optional-skills/creative/simple-english/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/creative/simple-english/SKILL.md) | MIT |
| `skills/import-packs/excalidraw` | [Hermes Agent optional-skills/creative/excalidraw/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/creative/excalidraw/SKILL.md) | MIT |
| `skills/import-packs/concept-diagrams` | [Hermes Agent optional-skills/creative/concept-diagrams/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/creative/concept-diagrams/SKILL.md) | MIT |
| `skills/import-packs/architecture-diagram` | [Hermes Agent skills/creative/architecture-diagram/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/creative/architecture-diagram/SKILL.md) | MIT |
| `skills/import-packs/code-wiki` | [Hermes Agent optional-skills/software-development/code-wiki/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/code-wiki/SKILL.md) | MIT |
| `skills/import-packs/pr-lens` | [Hermes Agent optional-skills/software-development/pr-lens/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/pr-lens/SKILL.md) | MIT |
| `skills/import-packs/ast-grep` | [Hermes Agent optional-skills/software-development/ast-grep/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/ast-grep/SKILL.md) | MIT |
| `skills/import-packs/node-inspect-debugger` | [Hermes Agent optional-skills/software-development/node-inspect-debugger/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/node-inspect-debugger/SKILL.md) | MIT |
| `skills/import-packs/python-debugpy` | [Hermes Agent optional-skills/software-development/python-debugpy/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/python-debugpy/SKILL.md) | MIT |
| `skills/import-packs/rest-graphql-debug` | [Hermes Agent optional-skills/software-development/rest-graphql-debug/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/software-development/rest-graphql-debug/SKILL.md) | MIT |
| `skills/import-packs/spike` | [Hermes Agent skills/software-development/spike/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/software-development/spike/SKILL.md) | MIT |
| `skills/import-packs/adversarial-ux-test` | [Hermes Agent optional-skills/dogfood/adversarial-ux-test/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/dogfood/adversarial-ux-test/SKILL.md) | MIT |
| `skills/import-packs/excel-author` | [Hermes Agent optional-skills/finance/excel-author/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/finance/excel-author/SKILL.md) | Apache-2.0 |
| `skills/import-packs/humanizer` | [Hermes Agent skills/creative/humanizer/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/creative/humanizer/SKILL.md) | MIT |
| `skills/import-packs/docker-management` | [Hermes Agent optional-skills/devops/docker-management/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/devops/docker-management/SKILL.md) | MIT |
| `skills/import-packs/fastmcp` | [Hermes Agent optional-skills/mcp/fastmcp/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/mcp/fastmcp/SKILL.md) | MIT |
| `skills/import-packs/rss-feeds` | [Hermes Agent optional-skills/research/rss-feeds/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/research/rss-feeds/SKILL.md) | MIT |
| `skills/import-packs/arxiv` | [Hermes Agent skills/research/arxiv/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/research/arxiv/SKILL.md) | MIT |
| `skills/import-packs/domain-intel` | [Hermes Agent optional-skills/research/domain-intel/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/research/domain-intel/SKILL.md) | MIT |
| `skills/import-packs/meeting-action-items` | [Hermes Agent skills/productivity/meeting-action-items/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/productivity/meeting-action-items/SKILL.md) | MIT |
| `skills/import-packs/document-to-action-items` | [Hermes Agent skills/productivity/document-to-action-items/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/productivity/document-to-action-items/SKILL.md) | MIT |
| `skills/import-packs/weekly-review-planning` | [Hermes Agent skills/productivity/weekly-review-planning/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/productivity/weekly-review-planning/SKILL.md) | MIT |
| `skills/import-packs/maps` | [Hermes Agent skills/productivity/maps/SKILL.md](https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/skills/productivity/maps/SKILL.md) | MIT |
| `skills/import-packs/weather` | [OpenClaw skills/weather/SKILL.md](https://github.com/openclaw/openclaw/blob/0b53e1442b4b2c15f3bcf63ff840f12605432356/skills/weather/SKILL.md) | MIT |

## Kokoro voices (downloaded on request)

- Not part of this repository or the installers. On Windows x64, GoatCitadel downloads them only when an operator chooses a Kokoro voice, checks each file's SHA-256, and runs them in a separate process.
- Speech engine: sherpa-onnx `1.13.8` (https://github.com/k2-fsa/sherpa-onnx, Apache-2.0), from the npm packages `sherpa-onnx-node` and `sherpa-onnx-win-x64`. Its Windows library includes ONNX Runtime (https://github.com/microsoft/onnxruntime, MIT) and eSpeak NG (https://github.com/espeak-ng/espeak-ng, GPL-3.0). GoatCitadel does not redistribute it, but, unlike with Piper, a small GoatCitadel program loads that library into its own process. Whether the GPL-3.0 part allows offering this download in a public release still needs a licence review.
- Voices: Kokoro-82M v1.0 (https://huggingface.co/hexgrad/Kokoro-82M, Apache-2.0), in the converted form at https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0, with eSpeak NG's English pronunciation data.
- The samples in `apps/mission-control-next/src/cockpit/areas/settings/voice-samples` are part of this repository. They are speech made with these voices, not recordings of people.
- Pins: `apps/gateway/src/voice-runtime/kokoro-catalog.ts`.

## Piper and the LJ Speech voice (downloaded on request)

- Not part of this repository or the installers. GoatCitadel downloads them only when an operator installs the voice for spoken replies, checks each file's SHA-256, and runs Piper as a separate program.
- Piper: https://github.com/rhasspy/piper, release `2023.11.14-2`, MIT. Its archive includes eSpeak NG (https://github.com/espeak-ng/espeak-ng, GPL-3.0), which GoatCitadel neither links to nor redistributes.
- Voice: `en_US-ljspeech-medium` from https://huggingface.co/rhasspy/piper-voices at `v1.0.0`, trained from scratch on the public domain LJ Speech recordings (https://keithito.com/LJ-Speech-Dataset/).
- The Lessac voice and the voices fine-tuned from it are not offered: the Lessac recordings are licensed for research only.
- Pins: `apps/gateway/src/voice-runtime/tts-catalog.ts`.
