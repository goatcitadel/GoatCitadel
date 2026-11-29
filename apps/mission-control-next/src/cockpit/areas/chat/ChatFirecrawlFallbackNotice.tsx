import { isWebSearchNativeEngine, type ChatToolRunRecord } from "@goatcitadel/contracts";
import { ENGINE_LABELS } from "../settings/web-search-state";

function executedSearchResults(run: ChatToolRunRecord): unknown[] {
  if (run.toolName === "browser.search" && run.status === "executed") return [run.result];
  const steps = run.result?.steps;
  if (run.toolName !== "chat.tool_batch" || !Array.isArray(steps)) return [];
  return steps
    .filter((step) => step?.toolName === "browser.search" && step.outcome === "executed")
    .map((step) => step.result);
}

function exhaustedFirecrawlBackups(args: Record<string, unknown> | undefined, reason: unknown): boolean {
  if (args?.backend !== "firecrawl" || args.firecrawlFallbackToNative === false || typeof reason !== "string") {
    return false;
  }
  // Older Gateways emit this prefix only after exhausting the configured built-in engines.
  // The reviewed arguments establish that Firecrawl came first. Keep raw failure text out of Chat.
  const firstEngine = /^(?:execution error: )?browser\.search failed: ([a-z]+):/u.exec(reason)?.[1];
  return isWebSearchNativeEngine(firstEngine);
}

function runExhaustedFirecrawlBackups(run: ChatToolRunRecord): boolean {
  if (run.toolName === "browser.search") {
    return (run.status === "failed" || run.status === "blocked") && exhaustedFirecrawlBackups(run.args, run.error);
  }
  const planned = run.args?.steps;
  const steps = run.result?.steps;
  if (run.toolName !== "chat.tool_batch" || !Array.isArray(steps) || !Array.isArray(planned)) return false;
  return steps.some(
    (step, index) =>
      step?.toolName === "browser.search" &&
      (step.outcome === "failed" || step.outcome === "blocked") &&
      planned[index]?.toolName === "browser.search" &&
      exhaustedFirecrawlBackups(planned[index].args, step.policyReason),
  );
}

export function summarizeFirecrawlSearchFallback(runs: readonly ChatToolRunRecord[]): string | undefined {
  let usedBackup = false;
  const engines = new Set<string>();
  for (const value of runs.flatMap(executedSearchResults)) {
    if (!value || typeof value !== "object") continue;
    const result = value as Record<string, unknown>;
    if (result.requestedBackend !== "firecrawl" || result.backend !== "native" || result.fallbackUsed !== true)
      continue;
    usedBackup = true;
    if (isWebSearchNativeEngine(result.engine)) engines.add(ENGINE_LABELS[result.engine]);
  }
  if (!usedBackup) {
    return runs.some(runExhaustedFirecrawlBackups)
      ? "Firecrawl was unavailable. The backup search engines couldn’t complete the search."
      : undefined;
  }
  if (engines.size === 0) return "Firecrawl was unavailable. Used backup web search.";
  const names = new Intl.ListFormat("en-US").format(engines);
  return `Firecrawl was unavailable. Used ${names} for web search.`;
}

export function ChatFirecrawlFallbackNotice({ runs }: { runs: readonly ChatToolRunRecord[] }) {
  const notice = summarizeFirecrawlSearchFallback(runs);
  return notice ? (
    <p className="text-status-waiting" role="note">
      {notice}
    </p>
  ) : null;
}
