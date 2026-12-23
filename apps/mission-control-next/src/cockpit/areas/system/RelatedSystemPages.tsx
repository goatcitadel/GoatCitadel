import { useQuery, type QueryKey } from "@tanstack/react-query";
import { fetchBrowserSessions } from "@goatcitadel/mission-control-shared/api/browser-sessions";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { fetchOpsQualitySnapshot } from "@goatcitadel/mission-control-shared/api/ops-quality";
import { fetchOpsSavedBoards } from "@goatcitadel/mission-control-shared/api/ops-saved-boards";
import { fetchRemoteWorkerRegistry } from "@goatcitadel/mission-control-shared/api/remote-workers";
import { fetchRuntimeRepairs } from "@goatcitadel/mission-control-shared/api/runtime-repairs";
import { fetchSessions } from "@goatcitadel/mission-control-shared/api/sessions";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { queryKeys } from "../../data/query-keys";
import { RELATED_PAGES_LIST, RelatedPageRow } from "../../ui/RelatedPageRow";
import { Section } from "../../ui/Section";
import { LIST_LIMIT } from "./browser-sessions-model";
import { buildRepairsPage } from "./repairs-page-model";
import { SYSTEM_VIEWS, type SystemTab, type SystemView } from "./system-views";

/** These states sit beside a link, so they may lag the page behind it by a minute: each is read again that often. */
const STATE_FRESH_MS = 60_000;
/** The Gateway answers with at most this many evaluations, so a full answer is a lower bound. */
const EVAL_LIMIT = 25;

/** A count read from a limited list: once the list is full, there may be more. */
const atLeast = (full: boolean, words: string) => (full ? `At least ${words}` : words);

interface StateSource {
  queryKey: QueryKey;
  queryFn: () => Promise<unknown>;
  select: (value: unknown) => string;
}

/** One page's answer in a few words. The key matches the page's own read where it has one, so the two share a copy. */
function source<T>(queryKey: QueryKey, queryFn: () => Promise<T>, words: (value: T) => string): StateSource {
  return { queryKey, queryFn, select: (value) => words(value as T) };
}

function stateSource(id: string, workspaceId: string): StateSource | undefined {
  switch (id) {
    case "repairs":
      return source(["system", "runtime-repairs"], fetchRuntimeRepairs, (snapshot) => {
        const page = buildRepairsPage(snapshot);
        if (page.state === "first_check_pending") return "Not checked yet";
        const stuck = page.open.filter((item) => !item.repaired).length;
        if (stuck) return `${stuck} to review`;
        return page.checks.every((check) => check.complete) ? "Nothing to repair" : "Some checks incomplete";
      });
    case "dashboards":
      return source(
        queryKeys.systemBoards(workspaceId),
        () => fetchOpsSavedBoards({ workspaceId }),
        ({ items }) => (items.length ? `${items.length} saved` : "None yet"),
      );
    case "sessions":
      return source(["system", "recent-sessions"], fetchSessions, ({ items }) =>
        items.length ? `${items.length} recent` : "None yet",
      );
    case "browser-sessions":
      return source(
        ["system", "browser-sessions", workspaceId, "related"],
        () => fetchBrowserSessions({ workspaceId, status: "active", limit: LIST_LIMIT }),
        (items) => {
          const active = items.filter((item) => item.workspaceId === workspaceId).length;
          return active ? atLeast(items.length >= LIST_LIMIT, `${active} active`) : "None active";
        },
      );
    case "quality":
      return source(
        [...queryKeys.systemQuality(), "snapshot", 200, EVAL_LIMIT],
        () => fetchOpsQualitySnapshot({ packLimit: 200, evalLimit: EVAL_LIMIT }),
        ({ metrics: { evalRunCount: count }, evalProof }) => {
          // A failed read of the results still arrives as an answer, with a count of zero.
          if (evalProof.state === "unknown" || evalProof.error) return "Unknown";
          return count ? atLeast(count >= EVAL_LIMIT, plural(count, "saved result")) : "None yet";
        },
      );
    case "workers":
      return source(
        ["system", "workers", workspaceId, "related"],
        () => fetchRemoteWorkerRegistry(workspaceId),
        ({ items, nextCursor }) => (items.length ? atLeast(Boolean(nextCursor), `${items.length} saved`) : "None yet"),
      );
    default:
      return undefined;
  }
}

function RelatedPage({ view, workspaceId, known }: { view: SystemView; workspaceId: string; known?: string }) {
  const read = known === undefined ? stateSource(view.id, workspaceId) : undefined;
  const state = useQuery({
    queryKey: read?.queryKey ?? ["system", "related", view.id],
    queryFn: read?.queryFn ?? (async () => null),
    select: read?.select,
    enabled: read !== undefined,
    staleTime: STATE_FRESH_MS,
    refetchInterval: (query) =>
      query.state.error && describeApiError(query.state.error).retryable === false ? false : STATE_FRESH_MS,
  });
  const words = known ?? (state.isError || !read ? "Unknown" : state.isPending ? "Checking…" : String(state.data));
  return (
    <RelatedPageRow
      href={view.path}
      scope={["related-system-page", workspaceId]}
      name={view.label}
      about={view.about}
      state={words}
    />
  );
}

/**
 * The pages a System tab owns besides its own, each with its state in a few words. It is a list on the page, not a
 * second tab row. `states` carries what the parent page already read, so that page is not asked twice.
 */
export function RelatedSystemPages({
  tab,
  workspaceId,
  states = {},
}: {
  tab: SystemTab;
  workspaceId: string;
  states?: Readonly<Record<string, string | undefined>>;
}) {
  const pages: readonly SystemView[] = SYSTEM_VIEWS.filter((view) => view.tab === tab && view.id !== tab);
  if (!pages.length) return null;
  return (
    <Section title="Related pages">
      <ul className={RELATED_PAGES_LIST}>
        {pages.map((view) => (
          <RelatedPage key={view.id} view={view} workspaceId={workspaceId} known={states[view.id]} />
        ))}
      </ul>
    </Section>
  );
}
