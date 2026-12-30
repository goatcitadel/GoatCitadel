import type { LearnedMemoryItemType, TraceMemoryCandidateType } from "@goatcitadel/contracts";
import { mapLearnedItemTypeToTraceCandidateType } from "./chat-memory-capture-service.js";
import { extractLearnedMemoryCandidates, isQuestionLikeMemoryLine } from "./learned-memory-utils.js";
import { isSelfPoisoning } from "./learning-turn-text.js";
import { memoryIntentSentences } from "./memory-intent-service.js";
import type { OperatorWindowMessage } from "./memory-precompaction-flush-service.js";

type LessonKind = "correction" | "successful_strategy" | "mistake" | "workflow";

interface WindowCandidate {
  message: OperatorWindowMessage;
  candidateType: TraceMemoryCandidateType;
  content: string;
  confidence: number;
  lesson?: LessonKind;
  itemType?: LearnedMemoryItemType;
}

function eligibleStatement(line: string): boolean {
  if (line.length > 1_000 || line.includes("?") || isSelfPoisoning(line)) return false;
  // A report that something never worked is not a standing "never" constraint.
  if (
    /\b(?:never|not|no longer|didn['’]t|hasn['’]t|isn['’]t|wasn['’]t)\s+(?:actually\s+)?(?:fixed|resolved|prevented|solved|worked|failed|caused|broke)\b/iu.test(
      line,
    )
  )
    return false;
  if (isQuestionLikeMemoryLine(line) && !/^what worked was\b/iu.test(line)) return false;
  if (/^(?:if|suppose|imagine|hypothetically|maybe|perhaps|example|log|assistant|system|tool|output)\b/iu.test(line))
    return false;
  return !/\b(?:might|could|would|probably|reportedly|said|says|quoted|according to|for example)\b/iu.test(line);
}

// Keep self-contained statements. "That worked" alone gives no procedure to repeat.
function lessonKind(line: string): LessonKind | undefined {
  if (line.length < 18 || !eligibleStatement(line)) return;
  if (
    /^(?:no|actually|correction)[,:\s]+(?:please )?(?:use|run|keep|set|check|avoid|switch)\s+\S+/iu.test(line) ||
    /^(?:please )?(?:use|run|keep|set|check|switch)\s+.+(?:\binstead of|\brather than|,\s*not)\s+\S+/iu.test(line)
  )
    return "correction";
  if (
    /\b(?:not|never|wasn['’]t|hasn['’]t|didn['’]t|isn['’]t|no longer)\b/iu.test(line) &&
    !/\b(?:didn['’]t|did not) work (?:because|when|without)\b/iu.test(line)
  )
    return;
  if (
    /\b(?:failed|broke|didn['’]t work|did not work)\s+(?:because|when|after|without)\s+\S+/iu.test(line) ||
    (/\b(?:caused|broke)\s+\S+/iu.test(line) && /\b(?:failure|error|regression|build|deployment|tests?)\b/iu.test(line))
  )
    return "mistake";
  if (
    /^(?:what worked was|(?:the )?fix was)\s+\S+/iu.test(line) ||
    (/^.{8,}\s(?:fixed|resolved|prevented|solved|worked for|worked because)\s+\S+/iu.test(line) &&
      !/\b(?:a|the|our|is|has|with) fixed\b/iu.test(line))
  )
    return "successful_strategy";
  if (
    /^(?:(?:my|our) [\w-]+ )?(?:workflow|procedure|checklist|for (?:every|each|all)|whenever|always|before (?:every|each)|first)\b.+\b(?:then|before|after|finally)\s+\S+/iu.test(
      line,
    )
  )
    return "workflow";
  return undefined;
}

/** Rank across the window before the shared proposal cap. Keep each observation
 * attached to the exact message that supports it, even when a later turn corrects it. */
export function* compactionCandidates(messages: OperatorWindowMessage[], local: boolean): Generator<WindowCandidate> {
  if (local) {
    const lessons: WindowCandidate[] = [];
    for (const message of messages) {
      // Never turn a sentence clipped by the intent parser into a complete lesson.
      if (!message.turnId || message.content.length > 8_000) continue;
      for (const content of memoryIntentSentences(message.content)) {
        const lesson = lessonKind(content);
        if (lesson)
          lessons.push({
            message,
            content,
            candidateType: "workflow",
            lesson,
            confidence: lesson === "correction" ? 0.9 : 0.8,
          });
      }
    }
    lessons.reverse();
    yield* lessons.filter((candidate) => candidate.lesson === "correction");
    yield* lessons.filter((candidate) => candidate.lesson !== "correction");
  }
  for (const message of messages) {
    for (const candidate of extractLearnedMemoryCandidates(message.content, "user")) {
      if (local && (message.content.length > 8_000 || !eligibleStatement(candidate.content))) continue;
      yield { message, ...candidate, candidateType: mapLearnedItemTypeToTraceCandidateType(candidate.itemType) };
    }
  }
}
