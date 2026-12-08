---
name: weather
description: "Look up current conditions or a short forecast for a specified location."
metadata:
  version: "0.1.0"
  tools: [http.get]
---

# Weather

<!-- Adapted from OpenClaw skills/weather/SKILL.md at 0b53e1442b4b2c15f3bcf63ff840f12605432356 (MIT, Copyright (c) 2026 OpenClaw Foundation). See THIRD_PARTY_NOTICES.md. -->

Confirm the place when a location name is ambiguous. Read the forecast from wttr.in through the governed network path and preserve the provider's timestamp, units, and local date. Give the conditions and requested forecast window in plain language. State when the source is unavailable or cannot resolve the place.
