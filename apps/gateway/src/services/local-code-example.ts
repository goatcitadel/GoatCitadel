import { SyntaxKind as K, type Expression, type FunctionDeclaration, type Statement } from "typescript-7/ast";
import * as ast from "typescript-7/ast/is";

type Literal = number | boolean | null | undefined | string;

export interface ArithmeticExample {
  fields: Map<string, Literal>;
  expected: number | null;
}

// Deliberately narrow. Only use a complete, explicit input/result pair from the
// current question. Never infer a result from a previous assistant answer.
export function readArithmeticExample(question: string): ArithmeticExample | undefined {
  const match =
    /\b(?:for example|example:)\s+([^\n;]{1,640}?)\s+should (?:leave|give|return|yield|produce)\s+(null|-?\d+(?:\.\d+)?)(?=[.!?](?:\s|$)|\s|$)/iu.exec(
      question,
    );
  if (!match) return;
  const fields = new Map<string, Literal>();
  for (const part of match[1]!.split(/,\s*(?:and\s+)?|\s+and\s+/u)) {
    const pair = /^([a-zA-Z_]\w*)\s*(?:[=:]\s*|\s+)(null|true|false|-?\d+(?:\.\d+)?)$/u.exec(part.trim());
    if (!pair || fields.has(pair[1]!)) return;
    const raw = pair[2]!;
    const value = raw === "null" ? null : raw === "true" ? true : raw === "false" ? false : Number(raw);
    if (typeof value === "number" && !Number.isFinite(value)) return;
    fields.set(pair[1]!, value);
  }
  const expected = match[2]!.toLowerCase() === "null" ? null : Number(match[2]);
  if (expected !== null && !Number.isFinite(expected)) return;
  return { fields, expected };
}

// Static constant propagation only. No JS evaluation, property lookup on host
// objects, imports, recursion into functions, or calls chosen by the model.
// Anything outside this small scalar subset leaves the example unverified.
const unsupported = Symbol("unsupported");
function numeric(value: Literal): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw unsupported;
  return value;
}

export function foldArithmeticExample(fn: FunctionDeclaration, example: ArithmeticExample): number | null | undefined {
  const parameter = fn.parameters[0]?.name;
  if (!parameter || !ast.isIdentifier(parameter) || !fn.body || fn.parameters.length !== 1) return;
  const input = parameter.text;
  const reserved = new Set(["Math", "Number", "undefined"]);
  if (reserved.has(input)) return;
  const values = new Map<string, Literal>();
  let remaining = 1500;

  function fold(expr: Expression): Literal {
    if (--remaining < 0) throw unsupported;
    if (ast.isNumericLiteral(expr)) return numeric(Number(expr.text.replaceAll("_", "")));
    if (ast.isStringLiteral(expr)) return expr.text;
    if (expr.kind === K.NullKeyword) return null;
    if (expr.kind === K.TrueKeyword) return true;
    if (expr.kind === K.FalseKeyword) return false;
    if (ast.isIdentifier(expr)) {
      if (expr.text === "undefined") return undefined;
      if (values.has(expr.text)) return values.get(expr.text);
      throw unsupported;
    }
    if (ast.isParenthesizedExpression(expr)) return fold(expr.expression);
    if (ast.isTypeOfExpression(expr)) return typeof fold(expr.expression);
    if (ast.isConditionalExpression(expr)) return fold(fold(expr.condition) ? expr.whenTrue : expr.whenFalse);
    if (ast.isPrefixUnaryExpression(expr)) {
      if (expr.operator === K.ExclamationToken) return !fold(expr.operand);
      if (expr.operator === K.MinusToken) return -numeric(fold(expr.operand));
    }
    if (ast.isPropertyAccessExpression(expr) && ast.isIdentifier(expr.expression) && expr.expression.text === input) {
      const field = expr.name.text;
      if (field in Object.prototype) throw unsupported;
      return example.fields.get(field);
    }
    if (ast.isCallExpression(expr) && ast.isPropertyAccessExpression(expr.expression)) {
      const callee = expr.expression;
      if (!ast.isIdentifier(callee.expression) || !expr.arguments.length || expr.arguments.length > 16)
        throw unsupported;
      const args = expr.arguments.map(fold);
      switch (callee.expression.text + "." + callee.name.text) {
        case "Number.isSafeInteger":
          return Number.isSafeInteger(args[0]);
        case "Number.isInteger":
          return Number.isInteger(args[0]);
        case "Number.isFinite":
          return Number.isFinite(args[0]);
        case "Math.ceil":
          return Math.ceil(numeric(args[0]));
        case "Math.floor":
          return Math.floor(numeric(args[0]));
        case "Math.round":
          return Math.round(numeric(args[0]));
        case "Math.trunc":
          return Math.trunc(numeric(args[0]));
        case "Math.min":
          return Math.min(...args.map(numeric));
        case "Math.max":
          return Math.max(...args.map(numeric));
      }
    }
    if (ast.isBinaryExpression(expr)) {
      const left = fold(expr.left);
      const op = expr.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken) return left && fold(expr.right);
      if (op === K.BarBarToken) return left || fold(expr.right);
      if (op === K.QuestionQuestionToken) return left ?? fold(expr.right);
      const right = fold(expr.right);
      if (op === K.EqualsEqualsEqualsToken) return left === right;
      if (op === K.ExclamationEqualsEqualsToken) return left !== right;
      const a = numeric(left),
        b = numeric(right);
      switch (op) {
        case K.PlusToken:
          return a + b;
        case K.MinusToken:
          return a - b;
        case K.AsteriskToken:
          return a * b;
        case K.SlashToken:
          return a / b;
        case K.LessThanToken:
          return a < b;
        case K.LessThanEqualsToken:
          return a <= b;
        case K.GreaterThanToken:
          return a > b;
        case K.GreaterThanEqualsToken:
          return a >= b;
      }
    }
    throw unsupported;
  }

  function visit(node: Statement): number | null | undefined {
    if (--remaining < 0) throw unsupported;
    if (ast.isBlock(node)) {
      for (const child of node.statements) {
        const result = visit(child);
        if (result !== undefined) return result;
      }
      return;
    }
    if (ast.isIfStatement(node)) {
      const branch = fold(node.expression) ? node.thenStatement : node.elseStatement;
      return branch && visit(branch);
    }
    if (ast.isReturnStatement(node) && node.expression) {
      const result = fold(node.expression);
      return result === null ? null : numeric(result);
    }
    if (ast.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (!ast.isIdentifier(d.name) || values.has(d.name.text) || reserved.has(d.name.text) || d.name.text === input)
          throw unsupported;
        values.set(d.name.text, d.initializer ? fold(d.initializer) : undefined);
      }
      return;
    }
    if (ast.isExpressionStatement(node)) {
      const expr = node.expression;
      if (
        ast.isBinaryExpression(expr) &&
        expr.operatorToken.kind === K.EqualsToken &&
        ast.isIdentifier(expr.left) &&
        values.has(expr.left.text)
      ) {
        values.set(expr.left.text, fold(expr.right));
        return;
      }
    }
    throw unsupported;
  }
  try {
    return visit(fn.body);
  } catch (error) {
    if (error !== unsupported && !(error instanceof RangeError)) throw error;
    return;
  }
}
