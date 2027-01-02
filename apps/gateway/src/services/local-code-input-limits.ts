import { SyntaxKind, type FunctionDeclaration, type Node } from "typescript-7/ast";
import * as ast from "typescript-7/ast/is";
import { foldArithmeticExample, type ArithmeticExample } from "./local-code-example.js";

interface InputLimits {
  capacity: string;
  output: string;
  used: string;
  ceiling: string;
}

// The same unit can have two different bounds. Only derive a rule when
// the user identifies the terms and makes the input ceiling independent
// of the output reservation. No inference from the name of a field.
export function readInputLimits(rules: string, numeric: string[], optional: string[]): InputLimits | undefined {
  if (!/\b(?:safe )?integers?\b/iu.test(rules) || !/\b(?:clamp(?:ed)?|floor(?:ed)?) (?:at|to) zero\b/iu.test(rules))
    return;
  const budgets = [...rules.matchAll(/\b(\w+) (?:minus|-) (\w+) output (?:minus|-) (\w+) input\b/giu)];
  if (budgets.length !== 1) return;
  const [, capacity, output, used] = budgets[0]!;
  const ceilings = [
    ...rules.matchAll(
      /\b(?:keep|maintain) (?:the )?(?:total )?(?:input|prompt)(?: size)? strictly below (\w+)\b|\boptional (\w+)\b[^.!?\n]{0,120}\.\s*(?:we must |must )?(?:stay|remain) strictly below it,? (?:even when|regardless of) output\b/giu,
    ),
  ];
  if (ceilings.length !== 1) return;
  const ceiling = ceilings[0]![1] ?? ceilings[0]![2]!;
  if (
    !optional.includes(ceiling) ||
    ![capacity, output, used].every((name) => name && numeric.includes(name)) ||
    new Set([capacity, output, used, ceiling]).size !== 4
  )
    return;
  // Avoid acting on an ambiguous or superseded rule.
  for (const statement of rules.split(/[.!?\n]/u)) {
    const words = statement.toLowerCase().split(/\W+/u);
    if (
      words.includes(ceiling.toLowerCase()) &&
      /\b(?:inclusive|instead|no longer|includes? (?:the )?(?:output|reservation)|not strictly|do not keep)\b/iu.test(
        statement,
      )
    )
      return;
  }
  return { capacity: capacity!, output: output!, used: used!, ceiling };
}

// Check the ordinary window first. Then vary the reservation under a
// tighter ceiling, test equality, and let the window bind. The probes
// are derived checks, never attributed to the user as supplied examples.
export function checkInputLimits(fn: FunctionDeclaration, rule: InputLimits): "matched" | "mismatched" | "unsupported" {
  const capacity = 32,
    used = 6;
  let mismatch = false;
  for (const output of [2, 5]) {
    const windowLimit = capacity - output;
    for (const ceiling of [undefined, used, used + 1, used + 4, windowLimit, capacity + 1]) {
      const fields: ArithmeticExample["fields"] = new Map([
        [rule.capacity, capacity],
        [rule.output, output],
        [rule.used, used],
      ]);
      if (ceiling !== undefined) fields.set(rule.ceiling, ceiling);
      const limit = ceiling === undefined ? windowLimit : Math.min(windowLimit, ceiling - 1);
      const expected = Math.max(0, limit - used);
      const actual = foldArithmeticExample(fn, { fields, expected });
      if (actual == null || (ceiling === undefined && actual !== expected)) return "unsupported";
      if (actual !== expected) mismatch = true;
    }
  }
  return mismatch ? "mismatched" : "matched";
}

// Limit the saved-scale repair to an input cost. An alias, comparison,
// assignment or second declaration makes the binding ambiguous.
export function usedOnlyAsDeduction(body: Node, name: Node): boolean {
  if (!ast.isIdentifier(name)) return false;
  const pending: Node[] = [body];
  let found = false;
  while (pending.length) {
    const node = pending.pop()!;
    if (node !== name && ast.isIdentifier(node) && node.text === name.text) {
      const parent = node.parent;
      if (
        !ast.isBinaryExpression(parent) ||
        parent.operatorToken.kind !== SyntaxKind.MinusToken ||
        parent.right !== node
      )
        return false;
      found = true;
    }
    node.forEachChild((child) => {
      pending.push(child);
    });
  }
  return found;
}

// Only remove a simple output term from a subtraction rooted in the
// exclusive input limit. Preserve the strict decrement and all other
// operands. The caller rechecks the whole function after any edit.
export function repeatedReservation(node: Node, input: string, rule: InputLimits) {
  if (!ast.isBinaryExpression(node) || node.operatorToken.kind !== SyntaxKind.MinusToken) return;
  if (
    ast.isBinaryExpression(node.parent) &&
    node.parent.left === node &&
    node.parent.operatorToken.kind === SyntaxKind.MinusToken
  )
    return;
  let current: Node = node;
  let decrement = false;
  let edit: { start: number; end: number } | undefined;
  while (ast.isBinaryExpression(current) && current.operatorToken.kind === SyntaxKind.MinusToken) {
    const term = current.right;
    if (ast.isNumericLiteral(term)) {
      if (decrement || term.text !== "1") return;
      decrement = true;
    } else {
      const name = ast.isIdentifier(term)
        ? term.text
        : ast.isPropertyAccessExpression(term) && ast.isIdentifier(term.expression) && term.expression.text === input
          ? term.name.text
          : undefined;
      if (!name) return;
      if (name === rule.output) {
        if (edit) return;
        edit = { start: current.left.end, end: term.end };
      }
    }
    current = current.left;
  }
  if (
    decrement &&
    ast.isPropertyAccessExpression(current) &&
    ast.isIdentifier(current.expression) &&
    current.expression.text === input &&
    current.name.text === rule.ceiling
  )
    return edit;
}
