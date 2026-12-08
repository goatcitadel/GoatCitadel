---
name: excel-author
description: "Plan auditable spreadsheets with clear inputs, formulas, and checks."
metadata:
  version: "0.1.0"
  tools: [fs.read]
---

# Excel author

<!-- Adapted from Hermes Agent optional-skills/finance/excel-author/SKILL.md at 11e2cf1c76efc93d561b15a2df2e781ecc4e85a8 (Apache-2.0, Anthropic). See THIRD_PARTY_NOTICES.md. -->

Agree on the output, units, and source data before designing the workbook. Separate inputs, calculations, and outputs into labeled ranges or sheets. Prefer formulas that recalculate over pasted totals, format inputs distinctly, and add reconciliation checks. Inspect formulas, references, and edge cases using a disposable workbook before writing to an approved destination.
