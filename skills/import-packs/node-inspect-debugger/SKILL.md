---
name: node-inspect-debugger
description: "Diagnose an operator-owned local Node process using the Node Inspector."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# Node Inspector

<!-- Adapted from Hermes Agent optional-skills/software-development/node-inspect-debugger/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Confirm the affected process and identify the request or input that reproduces the issue. Use an already approved local debugger session to set a breakpoint at the relevant module, inspect the call stack, and compare expected and actual state. Keep the inspector on loopback and leave credentials out of diagnostic output. Remove temporary breakpoints and detach when the reproduction is complete.
