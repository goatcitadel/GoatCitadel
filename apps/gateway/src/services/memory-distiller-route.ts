import type { LlmProviderSummary } from "@goatcitadel/contracts";

/**
 * Recorded as the fallback reason when the distiller would implicitly run on the active Claude Code CLI.
 * Each CLI call starts its own process, and the distiller blocks the turn's first token: live it delayed
 * the first text by 7-12 s and spent the operator's subscription on a call they never saw (#493).
 */
export const MEMORY_DISTILLER_SKIPPED_PER_CALL_CLI_REASON =
  "distiller_skipped: the active provider starts a Claude Code CLI process per call; the deterministic context was used";

/**
 * Recorded when everything found already fits the context budget and no distiller is configured. Shortening it
 * would make the operator wait for a second call to the model that is about to read it anyway.
 */
export const MEMORY_DISTILLER_NOT_NEEDED_REASON =
  "distiller_skipped: the selected memory already fits the context budget and is used as written";

export const MEMORY_DISTILLER_SHARED_SLOT_REASON =
  "distiller_skipped: using ranked sources to keep the local Chat model available";

/** Routes the skip through the distiller's existing deterministic fallback. */
export class MemoryDistillerSkippedError extends Error {
  public constructor(reason: string = MEMORY_DISTILLER_SKIPPED_PER_CALL_CLI_REASON) {
    super(reason);
    this.name = "MemoryDistillerSkippedError";
  }
}

/**
 * True when the distiller fell back to the active provider (no distiller provider is configured) and that
 * provider runs as a Claude Code CLI process. An operator who configured the CLI as the distiller keeps it.
 */
export function isImplicitPerCallCliDistiller(
  configuredProviderId: string | undefined,
  providerId: string,
  providers: readonly Pick<LlmProviderSummary, "providerId" | "apiStyle" | "resolvedApiStyle">[] = [],
): boolean {
  if (configuredProviderId) return false;
  const provider = providers.find((item) => item.providerId === providerId);
  return (provider?.resolvedApiStyle ?? provider?.apiStyle) === "claude-code-cli";
}
