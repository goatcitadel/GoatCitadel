---
name: fastmcp
description: "Design and test an operator-owned Python MCP server with explicit tool boundaries."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# FastMCP

<!-- Adapted from Hermes Agent optional-skills/mcp/fastmcp/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Describe each tool's input, output, side effects, and ownership before writing it. Start with one read-only tool and a fixture for its normal and refusal paths. Keep secrets in operator-managed configuration. Use the existing Gateway connector review to register the server and confirm the expected tools, transport, and policy before enabling access.
