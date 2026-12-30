import type {
  ChatNormalizationProfile,
  ChatSendMessageRequest,
  ChatTurnExecutionProfile,
} from "@goatcitadel/contracts";
import { hasPublicAmazonLookupIntent } from "../orchestration/live-data-detect.js";
import { hasPrivateDataReference } from "../orchestration/private-data-detect.js";
import { readOwnRequest } from "./chat-own-request.js";

export interface ResolveChatTurnExecutionProfileInput {
  readonly request: ChatSendMessageRequest;
  readonly content?: string;
}

const SIMPLE_WEB_LOOKUP_RE =
  /\b(?:look\s+up|search(?:\s+for)?|browse|web\s+search|find\s+(?:me\s+)?(?:the\s+)?(?:best|current|latest|recent)|what(?:'s| is)\s+(?:the\s+)?(?:best|current|latest|recent)|current|latest|recent|today|news|up-to-date|fresh)\b/i;
const DEEP_RESEARCH_RE =
  /\b(?:deep\s+(?:dive|research)|comprehensive|exhaustive|thorough|full\s+report|whitepaper|literature\s+review|compare\s+and\s+contrast|benchmarks?|teardown|review\s+the\s+repo|research\s+plan)\b/i;
const CODE_OR_REPO_RE =
  /\b(?:code|coding|repo|repository|codebase|workspace|implementation|implement|debug|bug|fix|patch|pull\s+request|tests?|typecheck|lint|commit|branch|github|openclaw|hermes-agent|hermes\s+agent)\b/i;
const LOCAL_FILE_RE = /\b(?:file|folder|directory|path|logs?|stack\s+trace|terminal|powershell|shell|cmd|script)\b/i;
const MEMORY_RE = /\b(?:remember|memory|memorize|recall\s+from\s+memory|save\s+this|store\s+this)\b/i;
const MUTATION_OR_APPROVAL_RE =
  /\b(?:delete|remove|send|post|publish|schedule|reschedule|buy|purchase|order|pay|transfer|deploy|merge|push|write|create\s+a\s+file)\b/i;
const DIRECT_URL_RE = /https?:\/\/\S+/i;
const TIME_QUERY_RE = /\b(?:time|timezone|time\s+zone|date|calendar)\b/i;

const WEB_RESTRICTION_RE =
  /\b(?:do\s+not|don['’]t|never|without|avoid|no)\s+(?:(?:browse|browsing|search|searching|look\s+up|looking\s+up)\s+(?:(?:on|using)\s+)?(?:the\s+)?(?:web|internet|online)\b|(?:web|internet|online)\s+(?:search(?:es|ing)?|browsing|lookups?)\b|(?:use|using)\s+(?:the\s+)?(?:web|internet|browser|web\s+tools)\b|brows(?:e|ing)(?=\s*[,.;!?]|\s*$|\s+(?:or|and)\b))/iu;

export function hasExplicitWebRestriction(content: string): boolean {
  // Quoted instructions and code may be the subject of the request.
  return WEB_RESTRICTION_RE.test(content.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/gu, " "));
}

export function resolveChatTurnExecutionProfile(input: ResolveChatTurnExecutionProfileInput): ChatTurnExecutionProfile {
  if (resolveChatNormalizationProfile(input) === "quick_web") {
    return "quick_web";
  }
  return "standard";
}

export function resolveChatNormalizationProfile(input: ResolveChatTurnExecutionProfileInput): ChatNormalizationProfile {
  const explicitProfile = input.request.normalizationProfile;
  if (explicitProfile === "quick_web" && hasExplicitWebRestriction(input.content ?? input.request.content)) {
    return "live";
  }
  if (explicitProfile) {
    return explicitProfile;
  }
  return shouldUseQuickWebProfile(input) ? "quick_web" : "live";
}

export function shouldUseQuickWebProfile(input: ResolveChatTurnExecutionProfileInput): boolean {
  const request = input.request;
  const content = (input.content ?? request.content ?? "").trim();
  if (!content || content.length > 420) {
    return false;
  }
  if (request.mode && request.mode !== "chat") {
    return false;
  }
  if (request.autoRoute || request.sideChatContext || request.parentDelegationStepId) {
    return false;
  }
  if (
    request.attachments?.length ||
    request.parts?.some((part) => part.type !== "text") ||
    request.mobileContext?.length
  ) {
    return false;
  }
  if (request.webMode === "off" || request.webMode === "deep" || hasExplicitWebRestriction(content)) {
    return false;
  }
  if (request.memoryMode === "on" || request.useMemory === true) {
    return false;
  }
  if (
    request.thinkingLevel === "extended" ||
    request.thinkingLevel === "deep" ||
    request.thinkingLevel === "max" ||
    request.thinkingLevel === "ultra"
  ) {
    return false;
  }
  if (request.subagentPolicy && request.subagentPolicy !== "off" && request.subagentPolicy !== "ask_when_useful") {
    return false;
  }
  if (
    /\b(?:use|run|start|launch|via|using)\s+(?:the\s+|a\s+)?browser\s+errands?\b/i.test(content) ||
    DIRECT_URL_RE.test(content) ||
    hasPublicAmazonLookupIntent(content) ||
    DEEP_RESEARCH_RE.test(content) ||
    CODE_OR_REPO_RE.test(content) ||
    LOCAL_FILE_RE.test(content) ||
    MEMORY_RE.test(content) ||
    MUTATION_OR_APPROVAL_RE.test(content) ||
    TIME_QUERY_RE.test(content) ||
    // Quick web offers only a web search, which cannot read the operator's own data.
    hasPrivateDataReference(content)
  ) {
    return false;
  }
  return SIMPLE_WEB_LOOKUP_RE.test(content);
}

export function executionProfileFromNormalizationProfile(
  normalizationProfile: ChatNormalizationProfile | undefined,
): ChatTurnExecutionProfile {
  return normalizationProfile === "quick_web" ? "quick_web" : "standard";
}

const CODING_ACTION_RE =
  /\b(?:build|create|implement|debug|fix|repair|modify|patch|write|generate|run|execute|test|validate)\b/iu;
const CODING_TARGET_RE =
  /\b(?:codebase|repository|repo|project|module|script|test suite|production code)\b|\b[\w.-]+\.(?:ps1|psm1|py|ts|tsx|js|jsx|mjs|cjs|rs|go|java|cs|sh|bat|cmd)\b/iu;
const CODING_ITERATION_RE =
  /\b(?:tests?|debug|failures?|bugs?|repair|fix|validate|verification|implement|execute|run)\b/iu;
const DIRECT_CODING_ACTION_RE = /\b(?:build|implement|debug|fix|repair|patch)\b/iu;
const CODE_FILE_ACTION_RE =
  /\b(?:create|write|generate|modify)\b[^\r\n.!?]{0,80}(?:\b(?:module|script|code)\b|\b[\w.-]+\.(?:ps1|psm1|py|ts|tsx|js|jsx|mjs|cjs|rs|go|java|cs|sh|bat|cmd)\b)/iu;
const EXPLANATORY_REQUEST_RE =
  /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:explain|compare|review|plan|describe|summari[sz]e|how|why)\b/iu;
const SEPARATE_CODING_REQUEST_RE =
  /^(?:(?:then|also)\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:implement|fix|repair|build|run\s+the\s+tests?|create\s+(?:the|a)\s+(?:project|script|module))\b/iu;

/** Server-owned admission hint. A local route and durable execution are required separately. */
export function detectSustainedCodingIntent(content: string): boolean {
  const text = readOwnRequest(content).trim();
  if (
    !text ||
    !CODING_ACTION_RE.test(text) ||
    !CODING_TARGET_RE.test(text) ||
    !(CODING_ITERATION_RE.test(text) || DIRECT_CODING_ACTION_RE.test(text) || CODE_FILE_ACTION_RE.test(text))
  ) {
    return false;
  }
  if (
    /^\s*(?:build|create|write|generate)\s+(?:a|an|the)?\s*(?:report|document|presentation|summary)\b/iu.test(text) &&
    !CODE_FILE_ACTION_RE.test(text)
  )
    return false;
  // A request to discuss a project is not authorization to edit or run it.
  if (
    EXPLANATORY_REQUEST_RE.test(text) &&
    !text.split(/(?<=[.!?])\s+|\r?\n/u).some((sentence) => SEPARATE_CODING_REQUEST_RE.test(sentence.trim()))
  ) {
    return false;
  }
  return true;
}

export function resolveSustainedLocalCodingProfile(input: {
  content: string;
  providerId?: string;
  durableEnabled: boolean;
  normalizationProfile?: ChatNormalizationProfile;
  /** A turn that is not a sustained local coding run: server-only work, or Plan first (see advisoryPlanning). */
  serverOnlyTurn?: boolean;
  /** Plan first offers no tools, so the coding-completion checks could never pass: it stays standard. */
  advisoryPlanning?: boolean;
}): ChatTurnExecutionProfile {
  if (
    input.advisoryPlanning ||
    input.normalizationProfile === "quick_web" ||
    input.normalizationProfile === "prompt_pack_harness" ||
    input.serverOnlyTurn ||
    !input.durableEnabled ||
    !detectSustainedCodingIntent(input.content)
  ) {
    return executionProfileFromNormalizationProfile(input.normalizationProfile);
  }
  const providerId = input.providerId?.trim().toLowerCase();
  return providerId && ["llamacpp", "lmstudio", "localai", "ollama"].includes(providerId)
    ? "sustained_local_coding"
    : "standard";
}
