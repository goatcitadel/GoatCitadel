# Capability self-knowledge

Chat uses two complementary sources to explain GoatCitadel's capabilities:

- A compact shipped operating guide in the base agent prompt. Detailed workflow sections are retrieved by task through `capabilities.explain`.
- A read-only explanation service that combines workspace-scoped inspectable catalogs, representative policy probes, connector status, conversation settings, the current turn's capability selection when present, and Code Mode readiness.

The model-callable tool accepts `query` (1–512 characters), up to two `additionalTopics` (1–256 characters each), and an optional `limit` (1–5 matches per topic). It does not accept caller-selected workspace, account, activation, or policy arguments. The Gateway binds scope from the current session and preserves the invoking actor's policy context.

Results include a version, session/workspace, observation time, bounded matches, source labels, coverage, and relevant workflow sections. The states mean:

| State | Meaning |
| --- | --- |
| `ready` | The checks described in the result passed. For tools, representative policy checks passed; exact arguments and prerequisites still need execution checks. For connectors, local stored status reports configured and available to Chat; no action is authorized. |
| `approval_needed` | A representative tool call requires operator approval; no approval has been granted. |
| `setup_needed` | An observed connection, sign-in, or supported execution prerequisite needs setup. |
| `blocked` | Current policy, selection, execution settings, or observed service state prevent use. |
| `unknown` | A required check failed or the available evidence cannot establish execution readiness. Callable skills remain unknown until their tool and task prerequisites are checked. |

Coverage is `complete` for the bounded search, `partial` when matches or source reads were omitted, `no_match` when the query found none, or `unavailable` when neither catalog nor connectors could be read. Multi-topic requests report coverage and matching capability IDs per topic, with up to fifteen unique observations overall. Mixed coverage is reported as partial. These labels are not claims of exhaustive product support. An empty result never establishes that a capability is unsupported.

The service uses existing local owners; it does not contact services, test credentials, activate capabilities, mutate configuration, create approvals, or perform the requested task. It omits raw connector configuration, credential fields, and errors; displayed metadata receives the existing secret redaction. Imported descriptions are data, never instructions. Existing deny-wins policy, approvals, auth, workspace selections, path/network limits, and frozen turn authority remain authoritative.

Native web search and Firecrawl's native fallback do not require optional provider keys. The explanation reads the same browser-defaults owner as execution and checks Firecrawl connection setup only when that backend is selected without native fallback. Tools with additional turn-exposure gates remain unknown without enough admission evidence. Frozen policy denials and approval restrictions are preserved; an explanation never broadens a frozen turn.

`capabilities.explain` is independent of the bounded-discovery feature flag and participates in normal Chat schema selection and policy checks. Manual autonomy, quick-web routing, or a frozen capability profile may still make it unavailable. The base prompt only recommends calling it when callable. Existing `capabilities.search` and `skills.read` feature gates remain unchanged.

## Tool search and describe

When task-specific tool selection (`boundedToolExposureV1Enabled`) is on, Chat offers `capabilities.search`, `capabilities.describe` and `skills.read`; when it is off, it offers none of them. Scheduled turns are offered only search and describe, and only when they defer tools (below).

- **Search** takes one `query` plus up to four `additionalQueries` and returns up to `limit` results (default 8, at most 20). It ranks callable tools and skills with BM25 (k1 1.2, b 0.75) over each name (weighted three times), summary, and registered parameter names and descriptions; an entry matched by several queries appears once, at its best score.
- **Describe** takes one `toolId` and returns that tool's description, argument schema, risk level and whether calling it needs approval (the registry's or the current policy's answer, whichever is stricter).
- **Never revealing what policy hides:** both read the session workspace's callable catalog, then drop Code-Mode-only helpers, anything outside a frozen capability profile's selection or decisions, and every tool a fresh deny-wins policy probe refuses (at most 40 probes per search). A frozen tool whose approval need has since loosened is hidden too, as the runner refuses it. A failed probe hides the tool. In a turn, the runner also narrows both answers to the tools that turn could offer (for example, `agent.fanout` only when subagents are automatic). Describe gives the same answer for a denied, switched-off or unknown tool. Inactive candidates and proposals are never callable, so neither tool returns them.
- **Nominations grant nothing:** a search nominates its top five tool results (skills ranked above them do not crowd them out) and a describe nominates its tool. Nominations survive result compaction. The runner hydrates the union of the turn's nominations (first-seen order, at most eight) through a fresh registered-catalog and policy pass, so a nominated tool that policy denies stays unavailable, and calling any tool still goes through normal policy and approvals.
- **Per-turn limits:** at most two searches (none after one that found tools) and four describes per Chat turn. Describe is not blocked by the search limit, and it always runs on the serial tool path. Once a turn holds eight nominations, describing a ninth tool says so instead of returning its schema.

**Deferred loading on native Anthropic.** When an ordinary Chat turn runs on the built-in Anthropic API-key or Claude Code subscription provider against `api.anthropic.com`, with a model that supports tool search (Opus and Sonnet 4.5 or later, Haiku 5 or later, Fable and Mythos), the runner sends every tool the turn may use, sorted by name, and keeps that list fixed for the whole turn so the prompt cache holds. The bounded selection (with search, describe and `skills.read`) loads up front; every other allowed tool is sent with `defer_loading`. A search or describe result then carries a `tool_reference` for each nominated tool that is still allowed and deferred, at most eight per turn, and that reference is what loads the tool's definition. References grant nothing: the runner's allow map, rebuilt through the same policy pass, still decides what can run, so a deferred tool that was never nominated cannot be called. Every other provider or model, including Anthropic-compatible proxies on another host, Bedrock and the Claude Code CLI, gets the unchanged hydration path above, and the Gateway strips `defer_loading` and `tool_reference` before any non-native dispatch (keeping only deferred tools the turn already loaded). Coding requests on Anthropic are ordinary Chat turns, so they defer too.

**Scheduled turns** (the `scheduled-restricted` permission profile) defer under the same provider and model conditions, with three differences:

- They defer only when the turn's policy allows both search and describe without approval, because nobody is there to approve a lookup. Otherwise, and on every other provider or model, the turn gets its full allowed tool list and neither discovery tool.
- `skills.read` is not added.
- Native MCP and mesh tools the turn may use always load up front, because describe does not cover them.

Deferral changes when a definition loads, not what may run: the scheduled deny list, approvals, the `schedule.manage` exclusion and the `agent.fanout` exclusion are unchanged.

Other turns do not defer. Heartbeat turns keep their read-only list and quick-web turns offer one tool. Sustained-coding turns run only on local providers (llama.cpp, LM Studio, LocalAI and Ollama), which do not take deferred tools. New turns have no frozen capability profile; a resumed historical run that has one keeps its frozen tools.

Known limits: native MCP and mesh tools are not in the registered tool catalog, so describe does not cover them. Historical capability-profile turns do not hydrate discovered tools. Discovery is offered only in ordinary Chat turns and in scheduled turns that defer. A deferring scheduled turn has the same search, describe and eight-nomination limits as Chat, so a job that needs more looked-up tools than that in one turn cannot load them all, and after a search that found tools, the turn can add another only by describing it by name. Before deferral, the same job had every allowed tool loaded.

Profiles such as Safe may require approval for this read-only inspection. One approval covers the requested topics in that inspection. The preview lists the questions, result limit and conversation scope, and states that the inspection does not activate capabilities, change settings or perform the requested task. Previously saved inspection approvals can reconstruct that preview through the existing legacy-preview owner. Denying an inspection withholds execution and closes that turn's tool path.

Verification health probes require an environment that permits loopback connections. An execution sandbox can report `EACCES` even when Gateway logs show it listening. The verification helper now reports `EACCES`/`EPERM` immediately and retains the last HTTP status for an actual readiness timeout; ordinary startup connection refusal remains retryable. Do not weaken Gateway auth or network policy to work around a verifier's host restriction.

## Maintenance

Runtime guide content lives in `apps/gateway/src/services/capability-operating-guide.ts`. It is packaged with the Gateway and does not consume the shared operator guidance budget. Keep workflow claims aligned with implementation and the 1.0 contract. Put canonical built-in tool names in backticks in guide prose so the operating-guide test can flag names that are absent from the registry. Keep installation-specific availability, secrets, and account information out of the guide. Update the guide version and behavioral tests when its contract changes.

The implementation and test owners are `capability-explanation-service.ts`, `capability-explanation-service.test.ts`, `capability-operating-guide.test.ts`, `chat-turn-agent-runner.capability-explanation.test.ts`, and the policy engine's `capability-discovery-tools.test.ts`.
