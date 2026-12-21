import { createRequire } from "node:module";
import type { Node, SourceFile } from "typescript";

/** Repository craft-floor candidates only. Resolve the optional compiler from this package, never the scanned tree. */
export function craftFloorSource(filePath: string, source: string): string {
  if (/\.css$/iu.test(filePath)) return cssSource(source);
  if (!/\.[jt]sx?$/iu.test(filePath)) return source;
  try {
    const ts: typeof import("typescript") = createRequire(import.meta.url)("typescript");
    const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true) as SourceFile & {
      parseDiagnostics?: readonly unknown[];
    };
    if (file.parseDiagnostics?.length !== 0) return source;
    const output = source.split("");
    function visit(node: Node) {
      if (
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isTypeParameterDeclaration(node) ||
        ts.isTypeOnlyImportOrExportDeclaration(node) ||
        (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))
      ) {
        output.fill(" ", node.pos, node.end);
      } else if (ts.isToken(node)) {
        // The gap before a token is trivia. Comment-like text inside JSX, strings and templates is content.
        if (!ts.isJsxText(node)) output.fill(" ", node.pos, node.getStart(file));
      } else {
        node.getChildren(file).forEach(visit);
      }
    }
    visit(file);
    return output.join("");
  } catch {
    // Installs may lack the development compiler. Uncertain syntax retains all the original checks.
    return source;
  }
}

// Only simple, top-level hiding rules qualify. Preserve variants, nested rules and mixed declarations.
const SIMPLE_SELECTOR = /^[.#]?[\w-]+(?:(?:\s+|\s*>\s*)[.#]?[\w-]+)*$/u;
const HIDE_ONLY = /^\s*display\s*:\s*none\s*(?:!\s*important\s*)?;?\s*$/iu;

function cssSource(source: string): string {
  const output = source.split("");
  let start = 0;
  let opening = 0;
  const expectedClosers: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
    } else if (char === '"' || char === "'") {
      const quote = char;
      while (++i < source.length && source[i] !== quote) {
        if (source[i] === "\\") i++;
        else if (source[i] === "\n" || source[i] === "\r") return source;
      }
      if (i >= source.length) return source;
    } else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return source;
      output.fill(" ", i, end + 2);
      i = end + 1;
    } else if (char === "{" || char === "[" || char === "(") {
      if (char === "{" && expectedClosers.length === 0) opening = i;
      expectedClosers.push(char === "{" ? "}" : char === "[" ? "]" : ")");
    } else if (char === "}" || char === "]" || char === ")") {
      if (expectedClosers.pop() !== char) return source;
      if (char !== "}" || expectedClosers.length !== 0) continue;
      if (HIDE_ONLY.test(output.slice(opening + 1, i).join(""))) {
        const selectors = output.slice(start, opening).join("").split(",");
        if (selectors.every((selector) => SIMPLE_SELECTOR.test(selector.trim()))) output.fill(" ", start, opening);
      }
      start = i + 1;
    } else if (char === ";" && expectedClosers.length === 0) {
      start = i + 1;
    }
  }
  return expectedClosers.length === 0 ? output.join("") : source;
}
