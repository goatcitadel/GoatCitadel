---
name: domain-intel
description: "Collect passive public DNS and registration evidence for a domain in scope."
metadata:
  version: "0.1.0"
  tools: [http.get]
---

# Domain intelligence

<!-- Adapted from Hermes Agent optional-skills/research/domain-intel/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Confirm the domain and the permitted scope. Use public registration, DNS, and certificate-transparency records through the governed network path. Record the source and observation time for each fact. Distinguish historical records from current ownership and flag conflicting data. Keep the work to passive lookup and omit personal contact details unless required for the authorized task.
