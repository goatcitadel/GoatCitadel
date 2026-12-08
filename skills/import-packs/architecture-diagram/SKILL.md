---
name: architecture-diagram
description: "Turn a system description into architecture diagrams with explicit boundaries."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# Architecture diagrams

<!-- Adapted from Hermes Agent skills/creative/architecture-diagram/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Start with the audience and the system boundary. Name the external actors, major components, data stores, and trust boundaries from verified sources. Draw the normal request path first, then show failure or recovery paths only where they change the reader's understanding. Label interfaces and the direction of data flow. Distinguish confirmed architecture from assumptions and link the underlying source files.
