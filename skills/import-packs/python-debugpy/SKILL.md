---
name: python-debugpy
description: "Diagnose Python behavior in an operator-owned local debug session."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# Python debugpy

<!-- Adapted from Hermes Agent optional-skills/software-development/python-debugpy/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Confirm the Python environment and the smallest input that reproduces the problem. Use an operator-managed local debugpy session, set a breakpoint in the owning function, and inspect the stack and relevant variables. Show the divergence from the expected behavior and propose a regression test. Keep the debug listener on loopback and close the session after diagnosis.
