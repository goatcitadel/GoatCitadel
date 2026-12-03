import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

function readCatalogEntries(source) {
  const file = ts.createSourceFile("integration-catalog.ts", source, ts.ScriptTarget.Latest, true);
  const catalog = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(({ name }) => ts.isIdentifier(name) && name.text === "INTEGRATION_CATALOG");
  const entries = catalog?.initializer;
  if (!entries || !ts.isArrayLiteralExpression(entries) || entries.elements.length === 0) {
    throw new Error("Expected a nonempty INTEGRATION_CATALOG array in integration-catalog.ts.");
  }

  return entries.elements.map((entry) => {
    if (!ts.isCallExpression(entry) || !ts.isIdentifier(entry.expression) || entry.expression.text !== "entry") {
      throw new Error("Expected an entry() call in INTEGRATION_CATALOG.");
    }
    const [kind, key, label, , maturity] = entry.arguments;
    if (![kind, key, label, maturity].every((value) => value && ts.isStringLiteral(value))) {
      throw new Error("Expected literal catalog identity, label, and maturity in entry().");
    }
    return { catalogId: [kind.text, key.text].join("."), label: label.text, maturity: maturity.text };
  });
}

function referencePattern(catalogId, label) {
  const names = [catalogId, label].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("(?<![\\w.-])(?:" + names.join("|") + ")(?![\\w-]|\\.[\\w])", "i");
}

export function findParityTruthViolations(catalogSource, parityMarkdown) {
  const incomplete = readCatalogEntries(catalogSource)
    .filter(({ maturity }) => maturity === "planned" || maturity === "beta")
    .map((entry) => ({ ...entry, reference: referencePattern(entry.catalogId, entry.label) }));
  const violations = [];
  let statusColumn = -1;
  for (const line of parityMarkdown.split(/\r?\n/)) {
    if (!line.startsWith("|")) {
      statusColumn = -1;
      continue;
    }
    const cells = line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells[0] === "ID" && cells[1] === "Requirement") {
      statusColumn = cells.indexOf("Status");
      continue;
    }
    const rowId = cells[0]?.match(/^`?(HX-(?:B)?\d+)`?$/)?.[1];
    if (!rowId || !/^`?complete`?$/.test(cells[statusColumn])) {
      continue;
    }
    for (const { catalogId, maturity, reference } of incomplete) {
      if (reference.test(cells[1])) violations.push({ rowId, catalogId, maturity });
    }
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const catalog = readFileSync(new URL("../apps/gateway/src/services/integration-catalog.ts", import.meta.url), "utf8");
  const parity = readFileSync(new URL("../docs/OPENCLAW_HERMES_PARITY_PROGRAM.md", import.meta.url), "utf8");
  const violations = findParityTruthViolations(catalog, parity);
  for (const { rowId, catalogId, maturity } of violations) {
    console.error("%s: %s has catalog maturity %s but its parity row is complete.", rowId, catalogId, maturity);
  }
  if (violations.length > 0) process.exitCode = 1;
}
