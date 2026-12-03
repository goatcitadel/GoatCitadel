# F12 Harness Availability Implementation Plan

**Goal** Retire the Codex CLI, Gemini CLI, and ACP harness entries from Gateway discovery and Mission Control's availability list.

**Architecture** The Gateway harness registry owns executable and configuration probing. The runtime availability service projects the registry output into both response lists. The existing Mission Control component continues consuming those lists.

## Steps

- [x] Update the Gateway registry test to require only Claude Code, OpenCode, and the governed scripted runner, and assert which executables are looked up.
- [x] Assert those exact IDs in both harness lists from GET /api/v1/agentic/availability. Run the assertions against the previous registry and confirm the retired IDs fail the tests.
- [x] Remove the three registry entries and their route environment reads. Bind the Gateway projection input to the retained registry IDs.
- [x] Replace the retired harness in the service and Mission Control fixtures with Claude Code. Update the named verification runner assertions and the harness boundary document.
- [x] Run the focused Gateway, Mission Control, OpenAI Codex OAuth, and fixed conversation adapter tests.
- [ ] Track the GitHub Verification Fast workflow and check the first PR review.
