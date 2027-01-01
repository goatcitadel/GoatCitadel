import { useKeyboardViewport } from "./use-keyboard-viewport";
import { SheetVisibility } from "../ui/sheet-visibility";
import { GatewayUnavailableContext } from "./gateway-unavailable-context";
import { EmbeddedPageHeaderProvider } from "../../features/native-routes/embedded-page-header";
import { Skeleton } from "../ui/Skeleton";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { ClassicOwnerLink } from "../ui/ClassicOwnerLink";
import {
  Activity,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import type { EventStreamConnectionState } from "@goatcitadel/mission-control-shared/api/shell-client";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { ChatArea } from "../areas/chat/ChatArea";
import { AreaErrorBoundary } from "../ui/AreaErrorBoundary";
import { useDeferredOverlay } from "../ui/deferred-overlay-owner";
import { GatewayUnavailableBanner } from "./GatewayUnavailableBanner";
import { CockpitNavigationContext, useCockpitNavigation } from "./cockpit-navigation-context";
import { CockpitNavigationProvider } from "./CockpitNavigationProvider";
import { InspectorPanel, InspectorProvider } from "./inspector";
import { ScopeLineProvider } from "./scope-line";
import { MobileNavigationSlot } from "./MobileNavigationSlot";
import { COCKPIT_AREAS } from "./routes";
import { Sidebar } from "./Sidebar";
import { ConversationSearch, ConversationSidebar } from "./conversation-sidebar";
import { ChatContextHandoffNotice } from "./use-cockpit-shell-switch";
import { IncomingScopeReview } from "./IncomingScopeReview";
import { useCockpitRoute } from "./use-cockpit-route";
import type { GatewayReachability } from "./use-gateway-reachability";
import {
  SettingsArea,
  InboxArea,
  WorkArea,
  AgentsArea,
  CapabilitiesArea,
  LibraryArea,
  SystemArea,
  Gallery,
  ChatProjects,
} from "./area-loaders";
import { applyCockpitAppearance } from "./cockpit-appearance";
import { useAreaShortcuts } from "./use-area-shortcuts";
import { cockpitDocumentTitle } from "./cockpit-document-title";
import { useFocusPageOnAreaChange } from "./use-focus-page-on-area-change";
import { useCockpitTitleDetailValue } from "./cockpit-title-detail";
import { useCockpitScroll } from "./use-cockpit-scroll";
import { getGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";

const ShortcutHelp = lazy(async () => ({ default: (await import("./ShortcutHelp")).ShortcutHelp }));

const loadCommandPalette = () => import("./CommandPalette").then((module) => module.CommandPalette);

interface CockpitShellProps {
  accessRevision?: number;
  streamState?: EventStreamConnectionState;
  gatewayReachability?: GatewayReachability;
  onVisibleSessionChange?: (sessionId: string | undefined) => void;
}

export function CockpitShell(props: CockpitShellProps) {
  const navigation = useContext(CockpitNavigationContext);
  return navigation ? (
    <CockpitShellContent {...props} />
  ) : (
    <CockpitNavigationProvider>
      <CockpitShellContent {...props} />
    </CockpitNavigationProvider>
  );
}

function CockpitShellContent({
  accessRevision,
  streamState = "closed",
  gatewayReachability,
  onVisibleSessionChange,
}: CockpitShellProps) {
  const { isTransitionPending } = useCockpitNavigation();
  const { area, rest, pathname, search, navigate, resolution } = useCockpitRoute();
  const areaLabel =
    resolution.kind === "missing"
      ? "Page not found"
      : resolution.kind === "classic"
        ? "Classic view"
        : (COCKPIT_AREAS.find((entry) => entry.area === area)?.label ?? (area === "gallery" ? "Gallery" : "Settings"));
  const firstRun = area === "settings" && rest[0] === "first-run";
  const { theme, density, activeCitadelId, activeWorkspaceId } = useUiPreferences();
  // Preserve the visited Chat's DOM/state, but dispose its effects while hidden.
  // Retention never crosses installation, Citadel or workspace boundaries.
  const chatScope = JSON.stringify([getGatewayApiBaseUrl(), activeCitadelId, activeWorkspaceId]);
  const mainScroll = useCockpitScroll(
    JSON.stringify([chatScope, getGatewayCallerScope(), pathname, search, window.location.hash]),
  );
  const retainedChat = useRef({ scope: chatScope, visited: false });
  if (retainedChat.current.scope !== chatScope) retainedChat.current = { scope: chatScope, visited: false };
  const nativeRoute = resolution.kind === "native";
  const conversationVisible = nativeRoute && area === "chat" && rest[0] !== "projects";
  const projectsVisible = nativeRoute && area === "chat" && rest[0] === "projects";
  if (conversationVisible) retainedChat.current.visited = true;
  const {
    runtime: Palette,
    open: paletteOpen,
    loading: paletteLoading,
    failure: paletteUnavailable,
    request: requestPalette,
    status: paletteStatus,
    trigger: paletteTrigger,
  } = useDeferredOverlay({ scopeKey: chatScope, load: loadCommandPalette });
  const [helpOpen, setHelpOpen] = useState<boolean | null>(null);
  const tablet = useMediaQuery(RESPONSIVE_QUERIES.tablet);
  // NV-13: phones get the tab bar and its status strip; the hidden sidebar must not keep reading.
  const wide = useMediaQuery(RESPONSIVE_QUERIES.abovePhone);
  const [collapseOverride, setCollapseOverride] = useState<boolean | null>(null);
  const sidebarCollapsed = collapseOverride ?? tablet;
  const [newChat, setNewChat] = useState<HTMLDivElement | null>(null);
  const [history, setHistory] = useState<HTMLDivElement | null>(null);
  const conversationSidebar = useMemo(
    () => (conversationVisible && wide && !sidebarCollapsed && newChat && history ? { newChat, history } : null),
    [conversationVisible, wide, sidebarCollapsed, newChat, history],
  );

  const titleDetail = useCockpitTitleDetailValue();
  // Capabilities' Advanced setup lives under Connectors in the address but is its own page.
  const titleSection =
    area === "capabilities" && rest[0] === "connectors" && rest[1] === "advanced" ? "advanced" : rest[0];
  const documentTitle = cockpitDocumentTitle(
    projectsVisible ? "Projects" : areaLabel,
    area === "chat" || area === "gallery" ? undefined : titleSection,
    area,
    conversationVisible || area === "work" ? titleDetail : undefined,
  );
  useEffect(() => {
    const previous = document.title;
    document.title = documentTitle;
    return () => {
      if (document.title === documentTitle) document.title = previous;
    };
  }, [documentTitle]);

  useKeyboardViewport();
  useFocusPageOnAreaChange(area);

  useLayoutEffect(() => {
    applyCockpitAppearance(theme, density);
    document.documentElement.dataset.shell = "cockpit";
    return () => {
      // A same-document handoff can transfer this marker before React unmounts us.
      if (document.documentElement.dataset.shell === "cockpit") delete document.documentElement.dataset.shell;
    };
  }, [theme, density]);

  const openPaletteFrom = useCallback(
    (trigger: HTMLButtonElement | null) => {
      if (isTransitionPending()) return;
      paletteTrigger.current = trigger;
      requestPalette(true);
    },
    [isTransitionPending, paletteTrigger, requestPalette],
  );
  const openPalette = useCallback(() => openPaletteFrom(null), [openPaletteFrom]);
  const openHelp = useCallback(() => {
    if (!isTransitionPending()) setHelpOpen(true);
  }, [isTransitionPending]);
  const toggleSidebar = useCallback(() => setCollapseOverride(!sidebarCollapsed), [sidebarCollapsed]);
  useAreaShortcuts({
    scope: chatScope + pathname + search,
    navigate,
    onPalette: openPalette,
    onHelp: openHelp,
    onToggleSidebar: toggleSidebar,
  });

  return (
    <InspectorProvider>
      <div className="cockpit-viewport cockpit-safe-x flex flex-col bg-canvas text-fg">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-70 focus:rounded-md focus:bg-overlay focus:px-3 focus:py-2 focus:text-sm focus:text-fg focus:shadow-overlay"
        >
          Skip to main content
        </a>
        <IncomingScopeReview />
        <ChatContextHandoffNotice />
        {paletteLoading ? (
          <span ref={paletteStatus} role="status" data-palette-loading className="px-3 py-2 text-sm text-fg-secondary">
            Loading command palette…
          </span>
        ) : paletteUnavailable ? (
          <p role="alert" className="px-3 py-2 text-sm text-fg-secondary">
            The command palette could not load. You can still use Cockpit navigation.
          </p>
        ) : null}
        {/* Above the scrolling row, so the outage notice never scrolls away and phones see it. */}
        {gatewayReachability?.unavailable ? (
          <GatewayUnavailableBanner reachability={gatewayReachability} inChat={area === "chat"} />
        ) : null}
        <div className="relative flex min-h-0 flex-1">
          {!firstRun && wide ? (
            <Sidebar
              onOpenPalette={openPalette}
              streamState={streamState}
              collapsed={sidebarCollapsed}
              onToggleCollapsed={toggleSidebar}
              newChatSlot={conversationVisible ? setNewChat : undefined}
              historySlot={conversationVisible ? setHistory : undefined}
            />
          ) : null}
          {/* Cockpit pages title themselves with AreaHeader, so embedded shared pages drop their own h1. */}
          <ScopeLineProvider>
            <EmbeddedPageHeaderProvider>
              <main
                ref={mainScroll}
                id="main-content"
                tabIndex={-1}
                // `relative` keeps sr-only text, which is absolutely positioned, inside this scroller. Without it that
                // text lengthens the document, and a deep link then scrolls the whole frame.
                className={
                  conversationVisible
                    ? "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                    : "relative min-w-0 flex-1 overflow-y-auto"
                }
              >
                {retainedChat.current.visited ? (
                  <Activity key={chatScope} mode={conversationVisible ? "visible" : "hidden"}>
                    {/* A new route query, such as the palette's New chat, retries a failed Chat. */}
                    <AreaErrorBoundary label="Chat" resetKey={chatScope + search}>
                      <GatewayUnavailableContext.Provider value={Boolean(gatewayReachability?.unavailable)}>
                        <SheetVisibility.Provider value={conversationVisible}>
                          <ConversationSearch.Provider value={openPaletteFrom}>
                            <ConversationSidebar.Provider value={conversationSidebar}>
                              <ChatArea
                                gatewayUnavailable={gatewayReachability?.unavailable}
                                onVisibleSessionChange={onVisibleSessionChange}
                              />
                            </ConversationSidebar.Provider>
                          </ConversationSearch.Provider>
                        </SheetVisibility.Provider>
                      </GatewayUnavailableContext.Provider>
                    </AreaErrorBoundary>
                  </Activity>
                ) : null}
                {projectsVisible ? (
                  <AreaErrorBoundary label="Projects" resetKey={pathname + search}>
                    <Suspense
                      fallback={
                        <p aria-busy="true" className="p-4">
                          Loading projects…
                        </p>
                      }
                    >
                      <ChatProjects />
                    </Suspense>
                  </AreaErrorBoundary>
                ) : null}
                {!nativeRoute ? (
                  <section className="p-6 space-y-4">
                    <h1 className="text-xl font-semibold">
                      {resolution.kind === "classic" ? "This view is available in Classic" : "Page not found"}
                    </h1>
                    {resolution.kind === "classic" ? (
                      <ClassicOwnerLink href={resolution.href} scope={chatScope} label={resolution.label} />
                    ) : (
                      <p>Choose a destination from the navigation to continue.</p>
                    )}
                  </section>
                ) : area !== "chat" ? (
                  // `key` remounts on an area change; the path retries a failed view after Back or a jump inside the area.
                  <AreaErrorBoundary
                    key={area}
                    label={areaLabel}
                    resetKey={pathname + search}
                    onGoToChat={() => navigate("/chat")}
                  >
                    <Suspense
                      key={area}
                      fallback={
                        <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
                          <p role="status" className="text-sm text-fg-muted">
                            Loading {areaLabel}…
                          </p>
                          <Skeleton className="h-8 w-48" />
                          <Skeleton className="h-4 w-80 max-w-full" />
                          <Skeleton className="h-10 w-full" />
                          <Skeleton className="h-40 w-full" />
                        </div>
                      }
                    >
                      {area === "gallery" ? (
                        <Gallery />
                      ) : area === "inbox" ? (
                        <InboxArea />
                      ) : area === "library" ? (
                        <LibraryArea accessRevision={accessRevision} />
                      ) : area === "system" ? (
                        <SystemArea />
                      ) : area === "work" ? (
                        <WorkArea />
                      ) : area === "agents" ? (
                        <AgentsArea key={accessRevision} />
                      ) : area === "capabilities" ? (
                        <CapabilitiesArea key={accessRevision} />
                      ) : area === "settings" ? (
                        <SettingsArea />
                      ) : null}
                    </Suspense>
                  </AreaErrorBoundary>
                ) : null}
              </main>
            </EmbeddedPageHeaderProvider>
          </ScopeLineProvider>
          <InspectorPanel area={area} />
        </div>
        {!firstRun && !wide ? <MobileNavigationSlot onOpenPalette={openPaletteFrom} streamState={streamState} /> : null}
      </div>
      {Palette ? <Palette open={paletteOpen} onOpenChange={requestPalette} /> : null}
      {helpOpen !== null ? (
        <AreaErrorBoundary label="Keyboard shortcuts" resetKey={chatScope}>
          <Suspense fallback={<p aria-busy="true">Loading keyboard shortcuts…</p>}>
            <ShortcutHelp open={helpOpen} onOpenChange={setHelpOpen} />
          </Suspense>
        </AreaErrorBoundary>
      ) : null}
    </InspectorProvider>
  );
}
