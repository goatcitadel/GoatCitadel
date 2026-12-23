import {
  hasUnsettledChatContextMutation,
  CHAT_CONTEXT_RELOAD_NOTE,
} from "@goatcitadel/mission-control-shared/state/scoped-operation-attempts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchLlmConfig } from "@goatcitadel/mission-control-shared/api/platform";
import { useCockpitShellSwitch } from "./use-cockpit-shell-switch";
import { useUiPreferences, type UiTheme } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { otherThemeOptions } from "./theme-options";
import { openPaletteDestination } from "../areas/settings/use-settings-search";
import { resourceTitle } from "../areas/library/resource-title";
import { Dialog } from "../ui/Dialog";
import { Button } from "../ui/Button";
import { useCockpitRoute } from "./use-cockpit-route";
import { useInspector } from "./inspector";
import { useCommandPaletteSearch } from "./use-command-palette-search";
import { useCommandNewChat } from "./use-command-new-chat";
import { useWorkspaceName } from "../data/use-workspace-name";
import { useModelLabel } from "../data/use-model-label";
import { lastVersionNote, recordView } from "../data/record-view";
import { useCommandPaletteViewCode } from "./use-command-palette-view-code";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import {
  chatSessionCreationBlocked,
  chatSessionCreationKey,
  readChatSessionCreation,
} from "@goatcitadel/mission-control-shared/state/chat-session-creation";
import type { PaletteObject } from "./command-palette-search";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const shellSwitch = useCockpitShellSwitch();
  const { navigate, requestTransition } = useCockpitRoute();
  const inspector = useInspector();
  const { themePreference, setTheme, density, setDensity, activeWorkspaceId, activeCitadelId } = useUiPreferences();
  const viewCode = useCommandPaletteViewCode(
    open,
    activeWorkspaceId,
    activeCitadelId,
    () =>
      !hasUnsettledChatContextMutation() &&
      (!activeWorkspaceId ||
        !chatSessionCreationBlocked(
          readChatSessionCreation(chatSessionCreationKey(getGatewayApiBaseUrl(), activeWorkspaceId)),
        )),
  );
  const View = viewCode.View;
  const [query, setQuery] = useState("");
  const scope = { workspaceId: activeWorkspaceId, citadelId: activeCitadelId };
  const search = useCommandPaletteSearch(open, scope, query);
  const config = useQuery({
    queryKey: ["system", "palette-model-default"],
    queryFn: fetchLlmConfig,
    enabled: open,
    staleTime: 0,
  });
  const configView = recordView(config);
  const currentConfig = open ? configView.record : undefined;
  const configAge = lastVersionNote(configView);
  const defaultModelLabel = useModelLabel(currentConfig?.activeProviderId, currentConfig?.activeModel, open);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  const run = (action: () => void) => {
    onOpenChange(false);
    action();
  };
  const newChat = useCommandNewChat(scope, open, (sessionId) =>
    run(() => navigate(`/chat?${new URLSearchParams({ shell: "cockpit", sessionId })}`)),
  );
  const workspaceName = useWorkspaceName(activeCitadelId, activeWorkspaceId, open && Boolean(activeWorkspaceId));
  // A confirmed creation that was already opened before this palette open is history, not news.
  // Unknown, failed and "opening failed" records stay visible because they prevent duplicates.
  const latestAttempt = useRef(newChat.attempt);
  useLayoutEffect(() => {
    latestAttempt.current = newChat.attempt;
  });
  const [attemptAtOpen, setAttemptAtOpen] = useState<typeof newChat.attempt>(undefined);
  useLayoutEffect(() => {
    setAttemptAtOpen(open ? latestAttempt.current : undefined);
  }, [open]);
  const visibleAttempt =
    newChat.attempt &&
    !(newChat.attempt === attemptAtOpen && newChat.attempt.state === "confirmed" && !newChat.attempt.openFailed)
      ? newChat.attempt
      : undefined;
  const nextDensity = density === "compact" ? "comfortable" : "compact";
  const onNewChat = () => {
    requestTransition(async (review) => {
      await newChat.create({
        isCurrent: review.isCurrent,
        onCreated: (sessionId) => {
          if (review.navigate(`/chat?${new URLSearchParams({ shell: "cockpit", sessionId })}`)) {
            onOpenChange(false);
          }
        },
      });
    });
  };
  const selectedSetting = useRef<string | undefined>(undefined);
  const onDestination = (href: string) => {
    selectedSetting.current = href.startsWith("/settings/") ? href.split("#")[1] : undefined;
    run(() => openPaletteDestination(href, navigate));
  };
  // Restoring focus to the search box would scroll a newly revealed control off a small screen.
  const selectedSettingTarget = () => {
    const anchor = selectedSetting.current;
    selectedSetting.current = undefined;
    if (!anchor || window.location.hash !== `#${anchor}`) return null;
    const target = document.getElementById(anchor);
    return target?.getAttribute("tabindex") === "-1" && !target.closest("[hidden]") ? target : null;
  };
  const onChooseModel = () => onDestination("/settings/models#providers");
  const onTheme = (next: UiTheme) => run(() => setTheme(next));
  const onDensity = () => run(() => setDensity(nextDensity));
  const onClassic = () => run(shellSwitch.request);
  const creationNotice = visibleAttempt ? (
    <div role="status" className="mb-2 px-3 text-sm text-fg-secondary">
      <p>{visibleAttempt.message}</p>
      {visibleAttempt.state === "confirmed" && visibleAttempt.sessionId ? (
        <Button
          ref={viewCode.createdRef}
          data-palette-created="true"
          size="sm"
          onClick={() =>
            run(() =>
              navigate(`/chat?${new URLSearchParams({ shell: "cockpit", sessionId: visibleAttempt.sessionId! })}`),
            )
          }
        >
          Open created conversation
        </Button>
      ) : null}
    </div>
  ) : null;
  const modelSummary = currentConfig
    ? `Default model: ${defaultModelLabel}.${configAge ? ` ${configAge}` : ""}`
    : config.isError
      ? "Default model unavailable."
      : "Reading the default model…";
  function selectObject(item: PaletteObject) {
    run(() => {
      if ("href" in item.target) navigate(item.target.href);
      else {
        const PaletteResourcePreview = viewCode.code?.PaletteResourcePreview;
        if (!PaletteResourcePreview) return;
        inspector.open({
          source: "palette-resource",
          title: resourceTitle(item.target.resource),
          body: <PaletteResourcePreview resource={item.target.resource} scope={scope} />,
        });
      }
    });
  }
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title="Command palette"
        description="Find commands, settings, conversations, Inbox items, and Library records."
        onOpenAutoFocus={viewCode.onOpenAutoFocus}
        getReturnFocus={selectedSettingTarget}
      >
        {View ? (
          <View
            query={query}
            setQuery={setQuery}
            inputRef={viewCode.inputRef}
            activeWorkspaceId={activeWorkspaceId}
            workspaceName={workspaceName}
            creationNotice={creationNotice}
            newChatBlocked={newChat.blocked || !activeWorkspaceId || !activeCitadelId}
            modelSummary={modelSummary}
            themeOptions={otherThemeOptions(themePreference)}
            densityAction={`Switch to ${nextDensity} density`}
            search={search}
            onNewChat={onNewChat}
            onChooseModel={onChooseModel}
            onTheme={onTheme}
            onDensity={onDensity}
            onClassic={onClassic}
            onDestination={onDestination}
            selectObject={selectObject}
          />
        ) : (
          <div ref={viewCode.pendingHost} className="flex min-w-0 flex-col">
            <input
              ref={viewCode.inputRef}
              aria-label="Search or run a command"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              maxLength={200}
              onCompositionStart={() => viewCode.setComposing(true)}
              onCompositionEnd={() => viewCode.setComposing(false)}
              onBlur={() => viewCode.setComposing(false)}
              placeholder="Search or run a command"
              className="h-10 min-w-0 border-b border-line-subtle bg-transparent px-3 text-base text-fg outline-none"
            />
            <p className="px-3 py-2 text-xs text-fg-muted">
              {activeWorkspaceId
                ? "Workspace: " + (workspaceName ?? "current workspace") + "."
                : "No workspace selected."}
              {query.trim().length < 2 ? " Type at least two characters to search." : ""}
            </p>
            {creationNotice}
            <p className="px-3 py-2 text-sm text-fg-secondary">
              {modelSummary} Opens Settings to change it. Conversation overrides stay in Chat.
            </p>
            {viewCode.failed ? (
              <div role="alert" className="min-h-24 space-y-2 px-3 py-2 text-sm">
                <p>
                  Command controls could not load. You can close the palette and keep using Cockpit, or reload the app.
                </p>
                <Button
                  size="sm"
                  disabled={!viewCode.reloadAllowed}
                  onClick={(event) => viewCode.openReload(event.currentTarget)}
                >
                  Reload app
                </Button>
                {!viewCode.reloadAllowed ? (
                  <p>
                    {hasUnsettledChatContextMutation()
                      ? CHAT_CONTEXT_RELOAD_NOTE
                      : "A conversation creation is still pending or unconfirmed. Close the palette and inspect conversation history before reloading."}
                  </p>
                ) : null}
              </div>
            ) : (
              <p role="status" className="min-h-24 px-3 py-2 text-sm text-fg-muted">
                Loading command controls…
              </p>
            )}
          </div>
        )}
      </Dialog>
      {viewCode.recovery}
      {shellSwitch.feedback}
    </>
  );
}
