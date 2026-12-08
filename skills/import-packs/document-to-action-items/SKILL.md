---
name: document-to-action-items
description: "Extract obligations, deliverables, and deadlines from authorized documents."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# Document action items

<!-- Adapted from Hermes Agent skills/productivity/document-to-action-items/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Read the in-scope document and identify clauses that commit someone to an action. Quote briefly or cite the section, then record the action, responsible party, due date or trigger, and dependencies. Separate obligations from recommendations. Preserve uncertainty when a deadline depends on a later event and surface conflicting clauses for the operator.
