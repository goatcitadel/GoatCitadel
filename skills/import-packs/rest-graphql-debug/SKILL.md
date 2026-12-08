---
name: rest-graphql-debug
description: "Diagnose an authorized API request from its schema, response, and logs."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# REST and GraphQL debugging

<!-- Adapted from Hermes Agent optional-skills/software-development/rest-graphql-debug/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Record the expected method or operation, endpoint, and response shape. Start from a previous authorized request or a local fixture and compare status, content type, request ID, and the response's error fields. For GraphQL, separate transport failures from errors in operation validation. Preserve a sanitized reproduction and change one variable at a time. Use the operator's existing credentials through the approved client.
