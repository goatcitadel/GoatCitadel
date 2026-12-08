---
name: maps
description: "Find a place or compare routes using public OpenStreetMap services."
metadata:
  version: "0.1.0"
  tools: [http.get]
---

# Maps

<!-- Adapted from Hermes Agent skills/productivity/maps/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Check that the operator is comfortable sending the location to the public provider. Disambiguate places before routing, and use the correct order for longitude and latitude. Respect the applicable public-service terms and limit requests to at most one per second. Report the source, travel mode, distance, and estimated duration. Treat route and accessibility estimates as approximate.
