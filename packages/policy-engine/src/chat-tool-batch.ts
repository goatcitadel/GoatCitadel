import { canonicalJsonString, redactStructuredSecrets, SECRET_ENV_KEY_PATTERN } from "@goatcitadel/contracts";

export const CHAT_TOOL_BATCH = "chat.tool_batch";
export const MAX_CHAT_TOOL_BATCH = 4;
export const AMAZON_RESULT_PLACEHOLDER = "https://www.amazon.com/dp/B000000000";

// These use the local policy executor and have no mutation or specialist approval owner.
const toolLabels: Record<string, string> = {
  "browser.search": "Search the web",
  "browser.navigate": "Read a web page",
  "time.now": "Read the current time",
  "memory.read": "Read workspace memory",
  "memory.search": "Search workspace memory",
  "fs.list": "List files",
  "fs.stat": "Inspect a file",
  "fs.read": "Read a file",
  "file.read_range": "Read part of a file",
  "code.search": "Search code",
  "code.search_files": "Find code files",
};

export interface ChatToolBatchStep {
  toolName: string;
  args: Record<string, unknown>;
}

export function amazonFallbackSearchQuery(query: string): string {
  const subject = query.match(/["“]([^"”]{3,160})["”]/u)?.[1] ?? query;
  return (
    subject
      .replace(/\bsite:\S+/gi, "")
      .replace(/\s+and then\s+(?:find|open|show|look)\b.*$/i, "")
      .replace(/\b(?:on|from|at)\s+(?:www\.)?amazon(?:\.com)?\b/gi, "")
      .replace(/^(?:(?:a|an|the|some|good)\s+)+/i, "")
      .replace(/^product\s+(?:page|listing)\s+for\s+(?:(?:a|an|the)\s+)?/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240) + " Amazon"
  ).trim();
}

export function isChatToolBatchMember(name: string): boolean {
  return Object.hasOwn(toolLabels, name);
}

export function readChatToolBatch(value: unknown): ChatToolBatchStep[] | undefined {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_CHAT_TOOL_BATCH) return;
  const seen = new Set<string>();
  const steps: ChatToolBatchStep[] = [];
  const credentialEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => SECRET_ENV_KEY_PATTERN.test(key)),
  );
  for (const entry of value as ChatToolBatchStep[]) {
    if (
      !entry ||
      !isChatToolBatchMember(entry.toolName) ||
      !entry.args ||
      typeof entry.args !== "object" ||
      Array.isArray(entry.args)
    )
      return;
    const args = Object.fromEntries(Object.entries(entry.args).filter(([, value]) => value !== undefined));
    // A plan must show the exact inputs people will authorize. Keep arguments
    // flat and leave sensitive or richer inputs to the tool's own review.
    if (
      Object.keys(args).some((key) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) ||
      Object.values(args).some(
        (arg) => !isReviewableValue(arg) && !(Array.isArray(arg) && arg.every(isReviewableValue)),
      )
    )
      return;
    const identity = canonicalJsonString({ toolName: entry.toolName, args });
    const visibleArgs = redactStructuredSecrets(args, { env: credentialEnv }).value;
    if (seen.has(identity) || identity.length > 2_000 || canonicalJsonString(visibleArgs) !== canonicalJsonString(args))
      return;
    seen.add(identity);
    steps.push({ toolName: entry.toolName, args });
  }
  const dependent = steps.filter(({ args }) => args.fromAmazonSearch !== undefined);
  const fallbacks = steps.filter(
    ({ args }) => args.amazonSearchFallback !== undefined || args.amazonCatalogFallback !== undefined,
  );
  const fallback = steps[1];
  const next = steps.at(-1);
  const hasFallback = fallbacks.length > 0;
  if (
    hasFallback &&
    (fallbacks.length !== 1 ||
      steps.length !== 3 ||
      steps[0]?.toolName !== "browser.search" ||
      !fallback ||
      fallback !== fallbacks[0] ||
      !isAmazonFallbackStep(fallback, steps[0]) ||
      dependent.length !== 1)
  )
    return;
  if (
    dependent.length &&
    (steps.length !== (hasFallback ? 3 : 2) ||
      dependent.length !== 1 ||
      (steps[0]?.toolName !== "browser.search" &&
        !(steps[0]?.toolName === "browser.navigate" && steps[0].args.collectAmazonProductLinks === true)) ||
      !next ||
      next !== dependent[0] ||
      next.toolName !== "browser.navigate" ||
      next.args.fromAmazonSearch !== true ||
      next.args.url !== AMAZON_RESULT_PLACEHOLDER)
  )
    return;
  return steps;
}

function isAmazonFallbackStep(fallback: ChatToolBatchStep, primary: ChatToolBatchStep): boolean {
  const { args } = fallback;
  if (args.amazonSearchFallback === true && args.amazonCatalogFallback === undefined) {
    return (
      fallback.toolName === "browser.search" &&
      typeof primary.args.query === "string" &&
      primary.args.query.startsWith("site:www.amazon.com ") &&
      args.query === amazonFallbackSearchQuery(primary.args.query.slice("site:www.amazon.com ".length))
    );
  }
  // Previously reviewed plans may contain a concrete page URL. They still require
  // exact URL matching and the ordinary browser policy on execution.
  return (
    fallback.toolName === "browser.navigate" &&
    args.amazonSearchFallback === undefined &&
    args.amazonCatalogFallback === true &&
    typeof args.url === "string" &&
    args.url.startsWith("https://") &&
    args.backend === "native" &&
    args.collectAmazonProductLinks === true
  );
}

export function amazonToolBatchRelevanceQuery(steps: ChatToolBatchStep[]): string | undefined {
  const fallback = steps[1]?.args;
  return fallback?.amazonSearchFallback === true && typeof fallback.query === "string" ? fallback.query : undefined;
}

export function selectAmazonSearchListing(
  result: Record<string, unknown> | undefined,
  relevanceQuery?: string,
): string | undefined {
  if (!Array.isArray(result?.results)) return;
  const tokens = amazonRelevanceTokens(relevanceQuery ?? "");
  let best: { url: string; score: number } | undefined;
  for (const hit of result.results.slice(0, 10)) {
    if (typeof hit?.url !== "string") continue;
    try {
      const url = new URL(hit.url);
      const product = /^\/(?:[^/]+\/)?(?:dp|gp\/(?:product|aw\/d))\/([a-z0-9]{10})(?:\/|$)/i.exec(url.pathname)?.[1];
      if (
        url.protocol === "https:" &&
        url.hostname === "www.amazon.com" &&
        !url.port &&
        !url.username &&
        !url.password &&
        product &&
        product !== "B000000000"
      ) {
        const productUrl = `https://www.amazon.com/gp/aw/d/${product.toUpperCase()}`;
        if (!tokens.size) return productUrl;
        const evidence = amazonRelevanceTokens(
          [url.pathname, hit.title, hit.snippet].filter((part) => typeof part === "string").join(" "),
        );
        const score = [...tokens].filter((term) => evidence.has(term)).length;
        if (score >= Math.min(tokens.size, 2) && (!best || score > best.score)) best = { url: productUrl, score };
      }
    } catch {
      // Search results may contain invalid or non-web URLs.
      continue;
    }
  }
  return best?.url;
}

const AMAZON_QUERY_STOP_WORDS = new Set(
  "amazon find look search please product listing page buy purchase some good best like need want for with the and from ideas something".split(
    " ",
  ),
);

function amazonRelevanceTokens(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (term) => term.length >= 2 && !AMAZON_QUERY_STOP_WORDS.has(term),
    ),
  );
}

function isReviewableValue(value: unknown): boolean {
  return (
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && !/[\p{Cc}\p{Cf}]/u.test(value))
  );
}

export function chatToolBatchPreview(steps: ChatToolBatchStep[]): Record<string, unknown> {
  const reviewedSteps = steps.map(({ toolName, args }) => ({
    title: toolLabels[toolName],
    input:
      args.fromAmazonSearch === true
        ? "Open one public Amazon.com product listing found by the approved lookup."
        : args.amazonSearchFallback === true
          ? `If the first search finds no matching listing, broaden the web search to: ${args.query}`
          : args.amazonCatalogFallback === true
            ? `If the web search finds no product page, look for Amazon.com listings at ${args.url}`
            : Object.entries(args)
                .map(([key, value]) => {
                  const label = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
                  return `${label[0]?.toUpperCase() ?? ""}${label.slice(1)} — ${Array.isArray(value) ? value.join(", ") : String(value)}`;
                })
                .join("\n") || "No additional inputs",
  }));
  return {
    toolName: CHAT_TOOL_BATCH,
    reviewKind: CHAT_TOOL_BATCH,
    summary: "Approve these actions together for this chat turn.",
    // Older installed approval views can read the same exact proposal.
    targets: reviewedSteps.map(({ title, input }) => `${title} — ${input}`),
    reviewedSteps,
  };
}
