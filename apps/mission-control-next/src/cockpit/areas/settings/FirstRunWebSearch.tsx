import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { RuntimeSettingsResponse } from "@goatcitadel/mission-control-shared/api/types";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useDraftLeave } from "../../../features/native-routes/library/DraftLeaveDialog";
import { toolGroupItemHref } from "../capabilities/tools/tool-links";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { FirecrawlSettings } from "./FirecrawlSettings";
import { McpDraftLeave } from "./McpDraftLeave";
import { SearchEngineOrderControl } from "./SearchEngineOrderControl";
import { WebSearchKeys } from "./WebSearchKeys";
import { useFirecrawlCheck } from "./use-firecrawl-check";
import { decodeEngineOrder, describeEngineOrder, readEngineOrder } from "./web-search-state";

export function FirstRunWebSearch({
  settings,
  scope,
  onContinue,
}: {
  settings: UseQueryResult<RuntimeSettingsResponse>;
  scope: string;
  onContinue: (choice: "reviewed" | "skipped") => void;
}) {
  const [showSettings, setShowSettings] = useState(false);
  const leave = useDraftLeave();
  const saved = settings.isError ? undefined : settings.data;
  const order = saved && readEngineOrder(saved);
  const firecrawl = saved?.web?.firecrawl;
  const usesFirecrawl = firecrawl?.enabled === true && firecrawl.defaultReadBackend === "firecrawl";
  const searchOff = saved?.switchedOffToolGroups?.includes("web_search") === true;
  const connection = useFirecrawlCheck(JSON.stringify([scope, saved?.revision, firecrawl?.baseUrl]));
  const { checkError, checking, runCheck } = connection;
  const check = connection.check?.baseUrl === firecrawl?.baseUrl.replace(/\/+$/u, "") ? connection.check : undefined;
  const canContinue = Boolean(
    firecrawl && !searchOff && !checking && !settings.isFetching && (usesFirecrawl ? check?.status === "ok" : order),
  );
  const advance = (choice: "reviewed" | "skipped") => leave.request(() => onContinue(choice));
  return (
    <section aria-labelledby="first-run-search-title" className="space-y-4">
      <h2 id="first-run-search-title" className="text-lg font-semibold text-fg">
        Set up web search
      </h2>
      {settings.isLoading ? (
        <p role="status" className="text-sm text-fg-muted">
          Reading your saved search settings…
        </p>
      ) : null}
      {settings.isError ? (
        <Callout tone="error">Search settings are unavailable. {describeApiError(settings.error).summary}</Callout>
      ) : null}
      {saved && !firecrawl ? (
        <Callout tone="warning">GoatCitadel did not report its web search settings.</Callout>
      ) : null}
      {searchOff ? (
        <Callout tone="warning">
          Web search tools are turned off.{" "}
          <NativeOwnerLink href={toolGroupItemHref("web_search")} scope={scope}>
            Open web search tools
          </NativeOwnerLink>
        </Callout>
      ) : null}
      {firecrawl ? (
        <dl className="grid gap-x-4 gap-y-1 break-words text-sm text-fg-secondary sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="font-medium text-fg">Saved search provider</dt>
          <dd>{usesFirecrawl ? "Firecrawl" : "Built-in browser"}</dd>
          {usesFirecrawl ? (
            <>
              <dt className="font-medium text-fg">Firecrawl server</dt>
              <dd className="break-all">{firecrawl.baseUrl}</dd>
            </>
          ) : null}
          <dt className="font-medium text-fg">{usesFirecrawl ? "Built-in backup" : "Search order"}</dt>
          <dd>
            {usesFirecrawl && !firecrawl.fallbackToNative
              ? "Off"
              : order
                ? describeEngineOrder(decodeEngineOrder(order))
                : "Unavailable"}
          </dd>
        </dl>
      ) : null}
      {usesFirecrawl && firecrawl.baseUrlAllowlisted === false && !check ? (
        <Callout tone="warning">
          GoatCitadel cannot use the saved Firecrawl address. Open the search settings below to review access to this
          server.
        </Callout>
      ) : null}
      {check ? <Callout tone={check.status === "ok" ? "info" : "warning"}>{check.message}</Callout> : null}
      {checkError ? <Callout tone="error">Could not check Firecrawl. {checkError}</Callout> : null}
      <div className="flex flex-wrap gap-2">
        {usesFirecrawl ? (
          <Button
            variant={canContinue ? "secondary" : "primary"}
            disabled={checking || settings.isFetching || searchOff}
            onClick={() => void runCheck()}
          >
            {checking ? "Testing Firecrawl…" : "Test Firecrawl connection"}
          </Button>
        ) : null}
        {settings.isError ? <Button onClick={() => void settings.refetch()}>Retry search settings</Button> : null}
        {saved ? (
          <Button
            aria-controls="first-run-search-settings"
            aria-expanded={showSettings}
            onClick={() => leave.request(() => setShowSettings(!showSettings))}
          >
            {showSettings ? "Hide search settings" : "Change search settings"}
          </Button>
        ) : null}
      </div>
      <div id="first-run-search-settings" hidden={!showSettings}>
        {showSettings && saved ? (
          <>
            <SearchEngineOrderControl settings={settings} />
            <FirecrawlSettings settings={settings} showConnectionControls={false} />
            <WebSearchKeys settings={settings} />
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {canContinue ? (
          <Button variant="primary" onClick={() => advance("reviewed")}>
            Continue to safety settings
          </Button>
        ) : null}
        <Button disabled={checking} onClick={() => advance("skipped")}>
          Skip web search setup
        </Button>
      </div>
      {!canContinue && !checking ? (
        <p className="text-xs text-fg-muted">Skipping keeps your saved search settings.</p>
      ) : null}
      <McpDraftLeave {...leave.dialogProps} />
    </section>
  );
}
