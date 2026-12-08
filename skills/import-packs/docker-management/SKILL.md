---
name: docker-management
description: "Inspect local containers and plan safe changes to Docker or Compose services."
metadata:
  version: "0.1.0"
  tools: [shell.exec]
---

# Docker management

<!-- Adapted from Hermes Agent optional-skills/devops/docker-management/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Identify the active Docker context, Compose project, and service before doing anything. Start by reading container status, recent logs, and health checks through the approved shell path. Identify mounted data and downstream dependencies before proposing a restart or removal. Ask before a disruptive or destructive operation. Verify the target service and its dependents afterward.
