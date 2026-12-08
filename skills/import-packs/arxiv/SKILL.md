---
name: arxiv
description: "Find papers through the official arXiv API and report their publication metadata."
metadata:
  version: "0.1.0"
  tools: [http.get]
---

# arXiv search

<!-- Adapted from Hermes Agent skills/research/arxiv/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (MIT, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md. -->

Translate the topic into title, abstract, or category terms. Query the official arXiv API through the approved network tool and keep the query narrow. Report each paper's title, authors, submission date, and canonical arXiv link, with a sentence about its relevance. Distinguish preprints from confirmed publications and label claims drawn only from an abstract.
