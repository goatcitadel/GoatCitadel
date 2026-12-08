---
name: meeting-action-items
description: "Extract decisions, owners, deadlines, and unresolved questions from meeting notes."
metadata:
  version: "0.1.0"
---

# Meeting action items

<!-- Adapted from Hermes Agent skills/productivity/meeting-action-items/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Separate decisions from proposals and concrete actions from open questions. For each action, record the task, the owner named in the notes, and any explicit date. Label missing or uncertain assignments. Consolidate duplicates without losing qualifiers and give brief evidence from the relevant section. Return a draft for review before any message, calendar update, or task creation.
