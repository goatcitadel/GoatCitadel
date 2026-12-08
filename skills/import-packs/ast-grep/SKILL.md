---
name: ast-grep
description: "Search source by syntax shape and preview matching structural edits."
metadata:
  version: "0.1.0"
  tools: [shell.exec]
---

# ast-grep

<!-- Adapted from Hermes Agent optional-skills/software-development/ast-grep/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2026 Yeongyu Kim). See THIRD_PARTY_NOTICES.md. -->

Use ordinary source search for literal text. Use an operator-installed ast-grep for a syntax-shaped query, with a language and directory scope. Validate the pattern against a small local example before running a read-only search. Review false positives, and show the proposed diff for any rewrite before changing files. Send shell actions through the existing Gateway policy.
