import { isSelfContainedFact } from "./local-chat-recall.js";

/** Match both sides of a closed exchange. A request for a short answer alone
 * says nothing about an operator's intent or a promise in the actual reply. */
export function isNonActionableExchange(userText: string, assistantText: string): boolean {
  if (userText.length > 240 || assistantText.length > 160) return false;
  const question = userText.trim();
  const answer = assistantText
    .trim()
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/[.!]$/, "");
  const literal = /^(?:reply|respond|answer) (?:only )?with (?:just )?([\w-]{1,40})[.!]?$/i.exec(question);
  if (literal) return answer === literal[1];
  if (isSelfContainedFact(question)) return /^[\p{L}\p{N}]+$/u.test(answer);

  const calculation =
    /^(?:(?:what is|what's|calculate|compute|solve) )?(-?\d+(?:\.\d+)? *(?:[+\-*/×÷]|plus|minus|times|divided by) *-?\d+(?:\.\d+)?)[?.!]?$/i.exec(
      question,
    );
  if (!calculation) return false;
  const expression = calculation[1]!.toLowerCase().replaceAll(" ", "");
  const sides = answer.toLowerCase().split(/\s+(?:is|equals)\s+|=/);
  if (sides.length === 2 && sides[0]!.replaceAll(" ", "") !== expression) return false;
  return sides.length <= 2 && /^-?\d+(?:\.\d+)?$/.test(sides.at(-1)!.trim());
}
