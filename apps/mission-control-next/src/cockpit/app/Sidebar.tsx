import { Fragment, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import {
  getGatewayCallerScopeRevision,
  getGatewayAccessRevision,
  subscribeGatewayCallerScope,
  subscribeGatewayAccessChange,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { useQuery } from "@tanstack/react-query";
import { Palette, PanelLeftClose, PanelLeftOpen, RotateCw, Search } from "lucide-react";
import { isModifiedClick } from "../lib/modified-click";
import { cockpitHref } from "./cockpit-history";
import { shortcutKeys, shortcutLabel } from "./platform-keys";
import { fetchWorkspaces } from "@goatcitadel/mission-control-shared/api/workspaces";
import type { EventStreamConnectionState } from "@goatcitadel/mission-control-shared/api/shell-client";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useDesktopUpdates } from "../../features/desktop-updates/desktop-update-bridge";
import { otherThemeOptions } from "./theme-options";
import { useCockpitShellSwitch } from "./use-cockpit-shell-switch";
import { queryKeys } from "../data/query-keys";
import { inboxCountLabel, inboxMatchesWorkspace, inboxNavigationLabel } from "../areas/inbox/inbox-presentation";
import { InboxCountBadge } from "./InboxCountBadge";
import { useOperatorInbox } from "../data/use-operator-inbox";
import { WorkRunningIndicator } from "./WorkRunningIndicator";
import { ScopeSwitcher } from "./ScopeSwitcher";
import { Button } from "../ui/Button";
import { CitadelMark } from "../ui/CitadelMark";
import { IconButton } from "../ui/IconButton";
import { Tooltip } from "../ui/Tooltip";
import { Kbd } from "../ui/Kbd";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/Menu";
import { NAV_DESTINATIONS, currentDestination } from "./area-navigation";
import { useCockpitRoute } from "./use-cockpit-route";
import { useCockpitPreload } from "./use-cockpit-preload";
import { useHealthDigestStatus } from "./use-health-digest";
import { HEALTH_TONE_ICON, presentCockpitStream } from "./stream-status";
import { importCollapsedStreamIndicator } from "./load-collapsed-stream-indicator";

type StreamRuntime = typeof import("./CollapsedStreamIndicator");
let streamRuntimeLoad: Promise<StreamRuntime> | undefined;
const loadStreamIndicator = () =>
  (streamRuntimeLoad ??= importCollapsedStreamIndicator().catch((cause) => {
    streamRuntimeLoad = undefined;
    throw cause;
  }));

// A keyed owner keeps navigation and authority changes from inheriting pending focus.
function DeferredStreamIndicator({ label, children }: { label: string; children: ReactNode }) {
  const [runtime, setRuntime] = useState<StreamRuntime | null>(null);
  const host = useRef<HTMLSpanElement>(null);
  const fallback = useRef<HTMLSpanElement | null>(null);
  const restore = useRef(false);
  useLayoutEffect(() => {
    let current = true;
    void loadStreamIndicator().then(
      (loaded) => {
        if (current) setRuntime(loaded);
      },
      () => {
        /* The labelled fallback remains usable after a code-load failure. */
      },
    );
    return () => {
      current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (runtime && restore.current) {
      host.current?.querySelector<HTMLElement>('[role="img"]')?.focus({ preventScroll: true });
      restore.current = false;
    }
  }, [runtime]);
  const Indicator = runtime?.CollapsedStreamIndicator;
  return (
    <span ref={host} className="inline-flex rounded-sm">
      {Indicator ? (
        <Indicator label={label}>{children}</Indicator>
      ) : (
        <span
          ref={(node) => {
            if (!node) restore.current = document.activeElement === fallback.current;
            fallback.current = node;
          }}
          tabIndex={0}
          role="img"
          aria-label={label}
          className="inline-flex rounded-sm"
        >
          {children}
        </span>
      )}
    </span>
  );
}

export function Sidebar({
  onOpenPalette,
  streamState,
  replayRecovery = false,
  collapsed = false,
  onToggleCollapsed,
  newChatSlot,
  historySlot,
}: {
  onOpenPalette: () => void;
  streamState: EventStreamConnectionState;
  replayRecovery?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  newChatSlot?: (element: HTMLDivElement | null) => void;
  historySlot?: (element: HTMLDivElement | null) => void;
}) {
  const caller = useSyncExternalStore(
    subscribeGatewayCallerScope,
    getGatewayCallerScopeRevision,
    getGatewayCallerScopeRevision,
  );
  const access = useSyncExternalStore(subscribeGatewayAccessChange, getGatewayAccessRevision, getGatewayAccessRevision);
  const shellSwitch = useCockpitShellSwitch();
  const { area, pathname, search, hash, navigate } = useCockpitRoute();
  const current = currentDestination(area, pathname);
  const preload = useCockpitPreload();
  const installedVersion = useDesktopUpdates()?.installedVersion;
  const showVersion =
    installedVersion?.trim() && installedVersion !== "unknown" && installedVersion !== "source checkout";
  const { activeCitadelId, activeWorkspaceId, themePreference, setTheme } = useUiPreferences();
  const workspaces = useQuery({
    queryKey: queryKeys.workspaces(activeCitadelId),
    queryFn: () => fetchWorkspaces("active", 200, activeCitadelId),
  });
  const workspaceId = activeWorkspaceId ?? "default";
  // NV-09: the four-read digest, not the full System › Health fan-out.
  const healthStatus = useHealthDigestStatus(workspaceId, true, true);
  const inbox = useOperatorInbox(workspaceId);
  const inboxCount = inboxCountLabel(
    !inbox.isError && inboxMatchesWorkspace(inbox.data, workspaceId) ? inbox.data : undefined,
  );
  const workspaceName =
    workspaces.data?.items.find((item) => item.workspaceId === activeWorkspaceId)?.name ?? "Workspace";
  const stream = presentCockpitStream(streamState, replayRecovery);
  // SH-01: status icons differ in shape per tone, so the rail never relies on colour alone.
  const { Icon: HealthIcon, text: healthText } = HEALTH_TONE_ICON[healthStatus.tone];
  const { Icon: StreamIcon, text: streamText } = stream;
  const conversations = current === "chat" && !collapsed && Boolean(newChatSlot && historySlot);

  return (
    <aside
      aria-label="Cockpit sidebar"
      data-collapsed={collapsed}
      className={`hidden min-h-0 shrink-0 flex-col gap-1 overflow-x-hidden overflow-y-auto overscroll-contain border-r border-line-subtle bg-sunken py-2 [scrollbar-width:thin] sm:flex ${collapsed ? "w-14 px-2" : "w-62 px-3 xl:w-72"}`}
    >
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2">
        {!collapsed ? (
          <a
            href={cockpitHref("/chat") ?? "/chat"}
            aria-label="GoatCitadel Chat"
            title="Chat (g then c)"
            onClick={(event) => {
              if (isModifiedClick(event)) return;
              event.preventDefault();
              navigate("/chat");
            }}
            className="inline-flex items-center gap-2 rounded-md px-1 text-md font-semibold text-fg hover:text-accent"
          >
            <CitadelMark className="size-6" />
            GoatCitadel
          </a>
        ) : null}
        <IconButton
          label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
          icon={
            collapsed ? (
              <PanelLeftOpen aria-hidden="true" className="size-4" />
            ) : (
              <PanelLeftClose aria-hidden="true" className="size-4" />
            )
          }
        />
      </div>
      <ScopeSwitcher compact={collapsed} workspaceName={workspaceName} />
      {conversations ? <div ref={newChatSlot} className="mt-1 shrink-0 empty:hidden" /> : null}
      <button
        type="button"
        aria-label="Search commands and records"
        aria-keyshortcuts={shortcutKeys("k")}
        title={`Search (${shortcutLabel("k")})`}
        onClick={onOpenPalette}
        className="flex min-h-8 shrink-0 items-center gap-2 rounded-md px-2 text-base text-fg-secondary hover:bg-raised hover:text-fg"
      >
        <Search aria-hidden="true" className="size-4" />
        {!collapsed ? (
          <>
            <span className="flex-1 text-left">Search</span>
            <Kbd>{shortcutLabel("k")}</Kbd>
          </>
        ) : null}
      </button>
      <nav aria-label="Areas" className={`flex flex-1 flex-col gap-0.5 ${conversations ? "min-h-108" : ""}`}>
        {NAV_DESTINATIONS.map((entry) => {
          if (conversations && (entry.area === "chat" || entry.area === "projects")) return null;
          const Icon = entry.Icon;
          return (
            <Fragment key={entry.area}>
              <a
                // The canonical cockpit URL, so a new tab opens Cockpit even when the saved shell is Classic.
                href={cockpitHref(entry.path) ?? entry.path}
                aria-label={entry.area === "inbox" ? inboxNavigationLabel(inboxCount) : entry.label}
                title={entry.shortcut ? `${entry.label} (g then ${entry.shortcut})` : entry.label}
                aria-current={current === entry.area ? "page" : undefined}
                aria-describedby={entry.area === "work" ? "cockpit-work-running-summary" : undefined}
                onClick={(event) => {
                  // SH-28: a real link, so Ctrl/Cmd-click and middle-click open the area in a new tab.
                  if (isModifiedClick(event)) return;
                  event.preventDefault();
                  navigate(entry.path);
                }}
                onPointerEnter={() => preload(entry.preloadArea)}
                onFocus={() => preload(entry.preloadArea)}
                onPointerDown={() => preload(entry.preloadArea)}
                data-current-row=""
                className="relative flex min-h-8 shrink-0 items-center gap-2 rounded-md px-2 text-base text-fg-secondary transition-colors hover:bg-raised aria-[current=page]:bg-accent/15 aria-[current=page]:font-semibold aria-[current=page]:text-fg"
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className={collapsed ? "sr-only" : "flex-1 text-left"}>{entry.label}</span>
                {entry.area === "work" ? <WorkRunningIndicator workspaceId={workspaceId} overlay={collapsed} /> : null}
                {entry.area === "inbox" && inboxCount ? (
                  <InboxCountBadge count={inboxCount} className={collapsed ? "absolute -top-1 right-0" : ""} />
                ) : null}
              </a>
              {entry.area === (conversations ? "work" : "projects") ? (
                <div
                  ref={conversations ? historySlot : undefined}
                  className={`my-1 flex flex-1 flex-col border-b border-line-subtle ${conversations ? "min-h-52 overflow-y-auto [scrollbar-width:thin]" : ""}`}
                />
              ) : null}
            </Fragment>
          );
        })}
      </nav>
      {healthStatus.phase === "unavailable" ? (
        <div className={`flex items-center gap-2 py-1 text-xs text-fg-muted ${collapsed ? "flex-col" : "px-2"}`}>
          <HealthIcon aria-hidden="true" className={`size-4 shrink-0 ${healthText}`} />
          <span className={collapsed ? "sr-only" : "flex-1"}>{healthStatus.label}</span>
          {collapsed ? (
            <IconButton
              label="Retry system checks"
              icon={<RotateCw aria-hidden="true" className="size-4" />}
              onClick={healthStatus.retry}
            />
          ) : (
            <Button size="sm" variant="ghost" aria-label="Retry system checks" onClick={healthStatus.retry}>
              Retry
            </Button>
          )}
        </div>
      ) : (
        <HealthLinkTip title={healthStatus.title}>
          <a
            href={cockpitHref("/system/health") ?? "/system/health"}
            onPointerEnter={() => preload("system")}
            onFocus={() => preload("system")}
            onClick={(event) => {
              if (isModifiedClick(event)) return;
              event.preventDefault();
              navigate("/system/health");
            }}
            className="flex min-h-8 items-center gap-2 px-2 py-1 text-xs text-fg-muted hover:text-fg"
          >
            <HealthIcon aria-hidden="true" className={`size-4 shrink-0 ${healthText}`} />
            <span className={collapsed ? "sr-only" : ""}>{healthStatus.label}</span>
          </a>
        </HealthLinkTip>
      )}
      <div
        data-stream-state={streamState}
        className={`flex items-center gap-2 py-1.5 text-xs text-fg-muted ${collapsed ? "flex-col" : "px-2"}`}
      >
        {collapsed ? (
          // The collapsed rail hides the label, so the icon is focusable and names itself in a tooltip.
          <DeferredStreamIndicator
            key={JSON.stringify([
              getGatewayApiBaseUrl(),
              caller,
              access,
              activeCitadelId,
              activeWorkspaceId,
              pathname,
              search,
              hash,
            ])}
            label={stream.label}
          >
            <StreamIcon aria-hidden="true" className={`size-4 ${streamText}`} />
          </DeferredStreamIndicator>
        ) : (
          <>
            <StreamIcon aria-hidden="true" className={`size-4 shrink-0 ${streamText}`} />
            <span className="flex-1">{stream.label}</span>
          </>
        )}
        <Menu modal={false} scopeKey={JSON.stringify([activeCitadelId, activeWorkspaceId, pathname, search, hash])}>
          <MenuTrigger
            aria-label="Appearance and layout"
            title="Appearance and layout"
            className="flex min-h-8 min-w-8 items-center justify-center rounded-md text-fg-secondary hover:bg-raised hover:text-fg"
          >
            <Palette aria-hidden="true" className="size-4" />
          </MenuTrigger>
          <MenuContent align="end">
            {collapsed && showVersion ? (
              <div className="wrap-anywhere px-2 py-1.5 text-xs text-fg-muted">Version {installedVersion}</div>
            ) : null}
            {otherThemeOptions(themePreference).map((option) => (
              <MenuItem key={option.value} onSelect={() => setTheme(option.value)}>
                {option.action}
              </MenuItem>
            ))}
            <MenuItem onSelect={shellSwitch.request}>Switch to the classic view</MenuItem>
          </MenuContent>
        </Menu>
      </div>
      {!collapsed && showVersion ? (
        <div className="wrap-anywhere px-2 text-xs text-fg-muted">Version {installedVersion}</div>
      ) : null}
      {shellSwitch.feedback}
    </aside>
  );
}

/** The health sentence (when there is one beyond the label) shows in the shared tooltip, not a native title. */
function HealthLinkTip({ title, children }: { title: string | undefined; children: ReactNode }) {
  return title ? <Tooltip label={title}>{children}</Tooltip> : <>{children}</>;
}
