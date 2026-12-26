import { lazy, Suspense, useCallback, useState } from "react";
import { buildAppHref, type AppRoute } from "../../../app/route-model";
import { resolveCockpitCompatibility } from "../../app/cockpit-compatibility";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { LIBRARY_SECTION_LABELS } from "./library-sections";

const PromptPacksWorkspace = lazy(async () => ({
  default: (await import("./prompt-packs/PromptPacksWorkspace")).PromptPacksWorkspace,
}));

const PACK_VIEW = "pack:";

/**
 * Library › Prompt packs, scoped to the active workspace: the pack list, one pack (`view=pack:<id>`), one of its
 * prompts (`testId`) or comparisons (`comparison`), or one exact saved run (`runId`, with `sessionId` and
 * `scoring`).
 */
export function LibraryPromptPacks({ workspaceId }: { workspaceId: string }) {
  const route = useCockpitRoute();
  const query = new URLSearchParams(route.search);
  const view = query.get("view") ?? "";
  const initialPackId = view.startsWith(PACK_VIEW) ? view.slice(PACK_VIEW.length).trim() || undefined : undefined;
  const testId = query.get("testId") || undefined;
  const comparisonId = query.get("comparison") || undefined;
  const requestedRun = query.get("runId"),
    requestedSession = query.get("sessionId"),
    requestedScoring = query.get("scoring");
  const initialRunId = requestedRun && requestedRun.trim() ? requestedRun : undefined,
    initialSessionId = requestedSession && requestedSession.trim() ? requestedSession : undefined;
  const focusError = ["view", "testId", "runId", "sessionId", "scoring", "comparison"].some(
    (key) => query.getAll(key).length > 1,
  )
    ? "The prompt-pack record link contains conflicting selection values."
    : (requestedRun !== null && requestedRun.length > 256) ||
        (requestedSession !== null && requestedSession.length > 256)
      ? "The prompt-pack run or session link is too long."
      : requestedRun !== null && !initialRunId
        ? "The prompt-pack run link is incomplete."
        : (requestedRun !== null || requestedSession !== null || requestedScoring !== null) &&
            (!initialPackId || !initialRunId)
          ? "Run and scoring inspection requires a prompt pack and run."
          : requestedSession !== null && !initialSessionId
            ? "The prompt-pack session link is incomplete."
            : requestedScoring !== null && requestedScoring !== "human" && requestedScoring !== "auto"
              ? "The requested prompt-pack scoring view is unavailable."
              : undefined;
  const navigate = useCallback(
    (target: AppRoute) => {
      const owner = resolveCockpitCompatibility(buildAppHref(target));
      if (owner.kind === "native") route.navigate(owner.href);
    },
    [route],
  );
  // A saved run belongs to its pack, so another pack in the link reads and checks that run anew.
  const record = JSON.stringify([initialRunId && initialPackId, initialRunId, initialSessionId, requestedScoring]);
  const [firstRecord] = useState(record);
  const [moved, setMoved] = useState(false);
  if (!moved && record !== firstRecord) setMoved(true);
  const header = <AreaHeader title={LIBRARY_SECTION_LABELS["prompt-packs"]} />;
  if (focusError) {
    const inspect = new URLSearchParams(route.search);
    for (const key of ["testId", "runId", "sessionId", "scoring", "comparison"]) inspect.delete(key);
    if (query.getAll("view").length !== 1) inspect.delete("view");
    return (
      <div className={AREA_PAGE}>
        {header}
        <section aria-label="Prompt-pack record outcome" className="space-y-3">
          <p role="status">{focusError}</p>
          <NativeOwnerLink
            href={`/library/prompt-packs?${inspect}${route.hash}`}
            scope={JSON.stringify([workspaceId, initialPackId, requestedRun, requestedSession, requestedScoring])}
          >
            {initialPackId && query.getAll("view").length === 1 ? "Inspect this pack" : "Browse prompt packs"}
          </NativeOwnerLink>
        </section>
      </div>
    );
  }
  return (
    <Suspense
      fallback={
        <div className={AREA_PAGE}>
          {header}
          <p role="status" className="text-sm text-fg-muted">
            Loading prompt packs…
          </p>
        </div>
      }
    >
      <PromptPacksWorkspace
        key={`${workspaceId}:${record}`}
        workspaceId={workspaceId}
        navigate={navigate}
        packId={initialPackId}
        testId={testId}
        comparisonId={comparisonId}
        runId={initialRunId}
        sessionId={initialSessionId}
        scoring={requestedScoring !== null}
        moved={moved}
      />
    </Suspense>
  );
}
