---
name: pr-lens
description: "Summarize a code diff as a sequence of reviewable visual steps."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# PR lens

<!-- Adapted from Hermes Agent optional-skills/software-development/pr-lens/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2026 Coldtea AI). See THIRD_PARTY_NOTICES.md. -->

Read the diff supplied by the operator or an authorized patch file and identify the behavior it changes. Group changes by the execution path they affect, then order the groups so a reviewer can follow the request from entry point to result. For each step, show filenames, relevant before/after behavior, and a question for the reviewer. Use a local diagram or storyboard if it makes the state changes clearer.
