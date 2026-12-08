# Upstream

- Source: Hermes Agent, `optional-skills/finance/excel-author/SKILL.md` (https://github.com/NousResearch/hermes-agent/blob/11e2cf1c76efc93d561b15a2df2e781ecc4e85a8/optional-skills/finance/excel-author/SKILL.md)
- Upstream commit: `11e2cf1c76efc93d561b15a2df2e781ecc4e85a8`
- License: Apache-2.0, Anthropic. See `LICENSE`.
- Pinned source credits: Anthropic (adapted by Nous Research).
- Additional origin: https://github.com/anthropics/financial-services/tree/main/plugins/vertical-plugins/financial-analysis/skills/xlsx-author
- Adaptation details: Anthropic’s xlsx-author and audit-xls, as credited by Hermes. Original xlsx-author source: Git blob 0d757862a9257f69801adaf6f93e2bf70f8a7fe9. Retains workbook verification conventions with newly written instructions. Omits code, templates and Office-specific branches.

## GoatCitadel changes

Rewrote the workflow as concise GoatCitadel instructions. Retained prose guidance only and omitted upstream examples, companion files and automatic setup. Existing GoatCitadel tools and operator-managed prerequisites provide any runtime actions.

## Original source SHA-256

| Source | SHA-256 |
| --- | --- |
| `optional-skills/finance/excel-author/SKILL.md` | `97251dcb52ca40eb746bef54a63825b2fb5c657f361df3a8f6861c369d490f46` |
| `anthropics/financial-services LICENSE (Git blob d645695673349e3947e8e5ae42332d0ac3164cd7)` | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

## Shipped files SHA-256

| File | SHA-256 |
| --- | --- |
| `SKILL.md` | `fd50659127cd5cec9ff2498e1427071582dc47afc38794263b2e3bf61f38165c` |
| `LICENSE` | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |
