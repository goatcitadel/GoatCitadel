import { rankComposerPaletteItems } from "./composer-palette-ranking.js";
export { rankComposerPaletteItems, nameMatchScore } from "./composer-palette-ranking.js";
import type {
  ComposerPaletteSourceId,
  ComposerPaletteSourceDefinition,
  ComposerPaletteItem,
  ComposerPaletteSourceFailure,
  ComposerPaletteSearchInput,
  ComposerPaletteSearchResult,
} from "./composer-palette.js";
interface CachedSourceResult {
  expiresAt: number;
  promise: Promise<ComposerPaletteItem[]>;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

const DEFAULT_RESULT_LIMIT = 24;

export class ComposerPaletteSourceRegistry {
  private readonly sources = new Map<ComposerPaletteSourceId, ComposerPaletteSourceDefinition>();
  private readonly cache = new Map<string, CachedSourceResult>();

  public constructor(
    sources: readonly ComposerPaletteSourceDefinition[],
    private readonly cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  ) {
    for (const source of sources) {
      this.sources.set(source.id, source);
    }
  }

  public async search(input: ComposerPaletteSearchInput): Promise<ComposerPaletteSearchResult> {
    const settled = await Promise.allSettled(
      [...this.sources.values()].map(async (source) => ({
        source,
        items: await this.loadSource(source, input),
      })),
    );
    const failures: ComposerPaletteSourceFailure[] = [];
    const loaded: ComposerPaletteItem[] = [];

    for (const [index, result] of settled.entries()) {
      const source = [...this.sources.values()][index];
      if (!source) continue;
      if (result.status === "fulfilled") {
        loaded.push(...result.value.items);
        continue;
      }
      failures.push({
        source: source.id,
        sourceLabel: source.label,
        message: result.reason instanceof Error ? result.reason.message : "Source unavailable",
      });
    }

    return {
      items: rankComposerPaletteItems(loaded, input.mode, input.query).slice(0, input.limit ?? DEFAULT_RESULT_LIMIT),
      failures,
    };
  }

  public clearSession(sessionKey: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${sessionKey}\u0000`)) this.cache.delete(key);
    }
  }

  private loadSource(
    source: ComposerPaletteSourceDefinition,
    context: ComposerPaletteSearchInput,
  ): Promise<ComposerPaletteItem[]> {
    if (source.queryDependent) return Promise.resolve().then(() => source.load(context));
    const cacheKey = `${context.sessionKey}\u0000${context.workspaceId}\u0000${source.id}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.promise;

    const promise = Promise.resolve().then(() => source.load(context));
    this.cache.set(cacheKey, { expiresAt: now + this.cacheTtlMs, promise });
    promise.catch(() => {
      if (this.cache.get(cacheKey)?.promise === promise) this.cache.delete(cacheKey);
    });
    return promise;
  }
}

export function createUrlPaletteItem(value: string): ComposerPaletteItem | null {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return {
    key: `url-${trimmed}`,
    command: trimmed,
    description: "Attach this URL through the existing governed knowledge-source flow.",
    applyValue: trimmed,
    source: "urls",
    sourceLabel: "URL",
    availabilityLabel: "Ready to attach",
    action: { type: "attach_url", url: trimmed },
    keywords: [parsed.hostname],
  };
}
