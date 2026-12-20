import { chatSidebarScopeKey } from "./chat-sidebar-scope-key";
import {
  CHAT_TURN_ACTIVE_STATUSES,
  type ChatHistoryWindowResponse,
  type ChatSessionSearchHitRecord,
  type ChatSessionBindingRecord,
  type ChatSessionPrefsRecord,
  type ChatSpecialistCandidateRecord,
  type LearnedMemoryItemRecord,
  type McpServerRecord,
  type McpServerTemplateRecord,
  type ProactivePolicy,
  type ProactiveRunRecord,
  type SkillListItem,
} from "@goatcitadel/contracts";
import {
  getGatewayAccessRevision,
  getGatewayCallerScope,
  getGatewayCallerScopeRevision,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { useCallback, useEffect, useRef, useState } from "react";
import { useChatThreadState } from "./use-chat-thread-state";
import {
  fetchChatSessionCoreState,
  fetchSettings,
  type ChatProjectsResponse,
  type ChatGeneratedArtifactsResponse,
  type ChatSessionsResponse,
  type ChatThreadKnowledgeAttachmentsResponse,
  type RuntimeSettingsResponse,
} from "@goatcitadel/mission-control-shared/api/client";
import { useRefreshSubscription } from "@goatcitadel/mission-control-shared/hooks/useRefreshSubscription";
import { recordClientDiagnostic } from "@goatcitadel/mission-control-shared/state/dev-diagnostics-store";
import { recordChatRefreshPhase } from "./chat-causality";
import { resolveChatRefreshPlan } from "./chat-page-pure-helpers";
import { retainedReloadMode, useCommitRefValue, type RetainedLoad } from "./retained-reload";
import { readRouteSidebarSession } from "./chat-route-session-read";
import {
  getDevBootstrapPromise,
  appendMissingSidebarSession,
  sidebarRefreshPriority,
  chatViewRefreshPhase,
  sidebarLoadDiagnostic,
  ignoredPrebootstrapRefreshDiagnostic,
  readSidebarBootstrap,
  routeFallbackSessionId,
  selectSidebarSession,
  sidebarActivityReconcileKey,
  type ChatSessionDataInput,
  type ChatCoreLoadOptions,
  type ChatSecondaryLoadOptions,
  type ChatSessionLoadOptions,
  type ChatViewRefreshOptions,
  resolveSidebarSessionLimit,
  runtimeCatalogBootstrapCache,
  sidebarBootstrapCache,
  type ChatHistoryView,
  type ChatSidebarLoadOptions,
  type CommandCatalogItem,
} from "./chat-session-data-bootstrap";

export type { ChatHistoryView, ChatSidebarLoadOptions, CommandCatalogItem } from "./chat-session-data-bootstrap";

type ChatHistoryCode = typeof import("./chat-session-history-code.js");
let historyCode: Promise<ChatHistoryCode> | undefined;
type ChatSessionEvidenceCode = typeof import("./chat-session-evidence-code.js");
let evidenceCode: Promise<ChatSessionEvidenceCode> | undefined;

const EMPTY_CATALOG = {
  commands: { items: [] },
  skills: { items: [] },
  servers: { items: [] },
  templates: { items: [] },
};

function loadChatHistoryCode() {
  return (historyCode ??= import("./chat-session-history-code.js").catch((error: unknown) => {
    historyCode = undefined;
    throw error;
  }));
}

function loadChatSessionEvidenceCode() {
  return (evidenceCode ??= import("./chat-session-evidence-code.js").catch((error: unknown) => {
    evidenceCode = undefined;
    throw error;
  }));
}

function gatewayScopeCurrent() {
  const access = getGatewayAccessRevision();
  const caller = getGatewayCallerScopeRevision();
  const gateway = getGatewayApiBaseUrl();
  return () =>
    access === getGatewayAccessRevision() &&
    caller === getGatewayCallerScopeRevision() &&
    gateway === getGatewayApiBaseUrl();
}

export function useChatSessionData(input: ChatSessionDataInput) {
  const {
    workspaceId,
    historyView,
    searchQuery,
    selectedSessionId,
    setSelectedSessionId,
    runtimeLlmConfig,
    setError,
    applyFetchedThreadRef,
    messageMutationVersionRef,
    lastLocalPrefMutationAtRef,
    surfaceMode,
  } = input;

  const [projects, setProjects] = useState<ChatProjectsResponse | null>(null);
  const [sessions, setSessions] = useState<ChatSessionsResponse | null>(null);
  const [thread, setThread] = useChatThreadState();
  const [historyError, setHistoryError] = useState<string | null>(null);
  const pendingHistoryId = thread?.historyPending && thread.sessionId === selectedSessionId ? selectedSessionId : null;
  const [prefs, setPrefs] = useState<ChatSessionPrefsRecord | null>(null);
  const [binding, setBinding] = useState<ChatSessionBindingRecord | null>(null);
  const [generatedArtifacts, setGeneratedArtifacts] = useState<ChatGeneratedArtifactsResponse | null>(null);
  const [threadKnowledgeAttachments, setThreadKnowledgeAttachments] =
    useState<ChatThreadKnowledgeAttachmentsResponse | null>(null);
  const [settings, setSettings] = useState<RuntimeSettingsResponse | null>(null);
  const [commandCatalog, setCommandCatalog] = useState<CommandCatalogItem[]>([]);
  const [proactiveStatus, setProactiveStatus] = useState<ProactivePolicy | null>(null);
  const [proactiveRuns, setProactiveRuns] = useState<ProactiveRunRecord[]>([]);
  const [learnedMemory, setLearnedMemory] = useState<LearnedMemoryItemRecord[]>([]);
  const [specialistCandidates, setSpecialistCandidates] = useState<ChatSpecialistCandidateRecord[]>([]);
  const [installedSkills, setInstalledSkills] = useState<SkillListItem[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
  const [mcpTemplates, setMcpTemplates] = useState<Array<McpServerTemplateRecord & { installed: boolean }>>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [secondaryLoading, setSecondaryLoading] = useState(false);
  const secondaryOwner = useRef(input.secondaryEnabled);
  secondaryOwner.current = input.secondaryEnabled;
  const secondaryScopeKey = JSON.stringify([workspaceId, input.viewIdentity]);
  const secondaryScope = useRef({ key: secondaryScopeKey });
  if (secondaryScope.current.key !== secondaryScopeKey) secondaryScope.current = { key: secondaryScopeKey };
  const renderedSecondaryScope = secondaryScope.current;
  const [sidebarNextCursor, setSidebarNextCursor] = useState<string | null>(null);
  const [sidebarLoadingMore, setSidebarLoadingMore] = useState(false);
  const [historicalWindow, setHistoricalWindow] = useState<ChatHistoryWindowResponse | null>(null);
  const [historicalWindowLoading, setHistoricalWindowLoading] = useState(false);
  const [historicalWindowError, setHistoricalWindowError] = useState<string | null>(null);
  const [historicalWindowTarget, setHistoricalWindowTarget] = useState<{
    workspaceId: string;
    sessionId: string;
  } | null>(null);
  const [historicalContinuationLoading, setHistoricalContinuationLoading] = useState<"older" | "newer" | null>(null);
  const [historicalContinuationError, setHistoricalContinuationError] = useState<string | null>(null);

  const initializedRef = useRef(false);
  const initializedScopeRef = useRef<string | null>(null);
  const sidebarNextCursorRef = useRef<string | null>(null);
  const loadCoreGenerationRef = useRef(0);
  const loadSecondaryGenerationRef = useRef(0);
  // Synced at commit, so a load settling after a switch compares against the session shown now.
  const selectedSessionIdRef = useRef(selectedSessionId);
  useCommitRefValue(selectedSessionIdRef, selectedSessionId);
  const loadSidebarGenerationRef = useRef(0);
  const sidebarScopeKey = chatSidebarScopeKey(input);
  const sidebarScope = useRef({ key: sidebarScopeKey });
  const [failedSidebarScope, setFailedSidebarScope] = useState<typeof sidebarScope.current | null>(null);
  if (sidebarScope.current.key !== sidebarScopeKey) sidebarScope.current = { key: sidebarScopeKey };
  const renderedSidebarScope = sidebarScope.current;
  const loadedSidebarPages = useRef<{ scope: typeof renderedSidebarScope; cursors: Array<string | undefined> }>({
    scope: renderedSidebarScope,
    cursors: [],
  });
  if (loadedSidebarPages.current.scope !== renderedSidebarScope)
    loadedSidebarPages.current = { scope: renderedSidebarScope, cursors: [] };
  const routeSelectionKey = JSON.stringify([sidebarScopeKey, input.routeSessionId]);
  const routeSelection = useRef({ key: routeSelectionKey, applied: false });
  if (routeSelection.current.key !== routeSelectionKey)
    routeSelection.current = { key: routeSelectionKey, applied: false };
  const renderedRouteSelection = routeSelection.current;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const routeSessionUnavailableRef = useRef(input.onRouteSessionUnavailable);
  routeSessionUnavailableRef.current = input.onRouteSessionUnavailable;
  const sidebarMounted = useRef(true);
  const sidebarExactRead = useRef<{ scope: typeof renderedSidebarScope; controller: AbortController } | null>(null);
  useEffect(
    () => () => {
      if (sidebarExactRead.current?.scope === renderedSidebarScope) sidebarExactRead.current.controller.abort();
    },
    [renderedSidebarScope],
  );
  useEffect(() => {
    sidebarMounted.current = true;
    return () => {
      sidebarMounted.current = false;
    };
  }, []);
  const historicalWindowGenerationRef = useRef(0);
  const historicalContinuationGenerationRef = useRef(0);
  const lastLoadedSessionIdRef = useRef<string | null>(null);
  // CH-47: what each mount effect last loaded, so a retained Chat shown again keeps its data.
  const sidebarLoadRef = useRef<RetainedLoad | null>(null);
  const catalogLoadRef = useRef<RetainedLoad | null>(null);
  const sessionLoadRef = useRef<RetainedLoad | null>(null);
  const refreshSubscriptionStartedAtRef = useRef<number>(0);
  const updateSidebarNextCursor = useCallback((nextCursor: string | null) => {
    sidebarNextCursorRef.current = nextCursor;
    setSidebarNextCursor(nextCursor);
  }, []);
  const clearSessionScopedState = useCallback(() => {
    setThread(null);
    setPrefs(null);
    setBinding(null);
    setGeneratedArtifacts(null);
    setThreadKnowledgeAttachments(null);
    setProactiveStatus(null);
    setProactiveRuns([]);
    setLearnedMemory([]);
    setSpecialistCandidates([]);
    setMessagesLoading(false);
    setSecondaryLoading(false);
  }, [setThread]);

  const loadSidebar = useCallback(
    async (nextHistoryView: ChatHistoryView = historyView, options: ChatSidebarLoadOptions = {}) => {
      if (
        !sidebarMounted.current ||
        sidebarScope.current !== renderedSidebarScope ||
        routeSelection.current !== renderedRouteSelection
      )
        return;
      const generation = ++loadSidebarGenerationRef.current;
      const access = getGatewayAccessRevision();
      const caller = getGatewayCallerScope();
      const callerRevision = getGatewayCallerScopeRevision();
      const gateway = getGatewayApiBaseUrl();
      sidebarExactRead.current?.controller.abort();
      const controller = new AbortController();
      sidebarExactRead.current = { scope: renderedSidebarScope, controller };
      const isCurrent = () =>
        sidebarMounted.current &&
        sidebarScope.current === renderedSidebarScope &&
        routeSelection.current === renderedRouteSelection &&
        generation === loadSidebarGenerationRef.current &&
        access === getGatewayAccessRevision() &&
        caller === getGatewayCallerScope() &&
        callerRevision === getGatewayCallerScopeRevision() &&
        gateway === getGatewayApiBaseUrl();
      const readRoute = (sessionId: string) =>
        readRouteSidebarSession(sessionId, {
          workspaceId,
          view: nextHistoryView,
          mode: surfaceMode,
          signal: controller.signal,
        });
      const trimmedSearchQuery = searchQuery.trim();
      const sessionLimit = resolveSidebarSessionLimit(nextHistoryView, trimmedSearchQuery);
      if (options.routeOnly) {
        // This generation displaced any pending append; its stale finalizer may
        // not clear state owned by this selection, so release loading here.
        setSidebarLoadingMore(false);
        const requested = !trimmedSearchQuery ? input.routeSessionId?.trim() : undefined;
        if (!requested || renderedRouteSelection.applied) return;
        if (!sessionsRef.current?.items.some((item) => item.sessionId === requested)) {
          const record = await readRoute(requested);
          if (!isCurrent()) return;
          if (!record) {
            // A stale or foreign link keeps the conversation already shown; the host clears the bad address.
            renderedRouteSelection.applied = true;
            routeSessionUnavailableRef.current?.(
              requested,
              routeFallbackSessionId(selectedSessionIdRef.current, sessionsRef.current),
            );
            return;
          }
          setSessions((current) =>
            !current || !isCurrent() ? current : appendMissingSidebarSession(current, requested, record),
          );
        }
        if (isCurrent()) {
          renderedRouteSelection.applied = true;
          setSelectedSessionId(requested);
        }
        return;
      }
      const pageRequest = {
        workspaceId,
        view: nextHistoryView,
        query: trimmedSearchQuery,
        limit: sessionLimit,
        mode: surfaceMode,
        signal: controller.signal,
      };
      if (options.reconcileLoadedRange) {
        setSidebarLoadingMore(false);
        // Repeat the retained page reads in batches. Preserve their ordering and
        // continuation anchor; a completed turn may reorder the server's first page.
        const retainedCursors = loadedSidebarPages.current.cursors;
        const cursors = retainedCursors.length ? [...retainedCursors] : [undefined];
        try {
          const { reconcileSidebarPages } = await loadChatHistoryCode();
          if (!isCurrent()) return;
          const reconcile = await reconcileSidebarPages(pageRequest, cursors, () => sessionsRef.current, isCurrent);
          if (!reconcile || !isCurrent()) return;
          setSessions((current) => (current && isCurrent() ? reconcile(current) : current));
          // Reconciliation cannot bootstrap a missing list or hydrate an unapplied deep link.
          if (
            retainedCursors.length &&
            sessionsRef.current &&
            nextHistoryView === historyView &&
            (trimmedSearchQuery || !input.routeSessionId?.trim() || renderedRouteSelection.applied)
          )
            setFailedSidebarScope((current) => (isCurrent() ? null : current));
        } catch (error) {
          if (isCurrent()) throw error;
        }
        return;
      }
      const append = Boolean(options.append);
      const cursor = append ? (sidebarNextCursorRef.current ?? undefined) : undefined;
      if (append && !cursor) {
        return;
      }
      if (!append) {
        setSidebarLoadingMore(false);
      }
      recordClientDiagnostic(sidebarLoadDiagnostic(workspaceId, nextHistoryView, sessionLimit, append, surfaceMode));
      if (append) {
        setSidebarLoadingMore(true);
        try {
          const { readSidebarPage, appendSidebarSessions } = await loadChatHistoryCode();
          if (!isCurrent()) return;
          const nextSessions = await readSidebarPage(pageRequest, cursor);
          if (!isCurrent()) return;
          setSessions((current) => {
            if (!isCurrent()) return current;
            return appendSidebarSessions(current, nextSessions);
          });
          if (!loadedSidebarPages.current.cursors.includes(cursor)) loadedSidebarPages.current.cursors.push(cursor);
          updateSidebarNextCursor(nextSessions.nextCursor ?? null);
        } catch {
          if (isCurrent()) setError("Couldn't load more Chat sessions. Try again.");
        } finally {
          if (isCurrent()) {
            setSidebarLoadingMore(false);
          }
        }
        return;
      }
      const cacheKey = JSON.stringify([
        gateway,
        caller,
        callerRevision,
        access,
        workspaceId,
        input.viewIdentity,
        nextHistoryView,
        trimmedSearchQuery,
        sessionLimit,
        surfaceMode ?? "all",
      ]);
      const requestedSessionId = !trimmedSearchQuery ? input.routeSessionId?.trim() : undefined;
      let nextProjects: ChatProjectsResponse;
      let nextSessions: ChatSessionsResponse;
      try {
        ({ projects: nextProjects, sessions: nextSessions } = await getDevBootstrapPromise(
          sidebarBootstrapCache,
          cacheKey,
          () =>
            readSidebarBootstrap({
              workspaceId,
              view: nextHistoryView,
              query: trimmedSearchQuery,
              limit: sessionLimit,
              surfaceMode,
            }),
          { bypassCache: options.bypassCache },
        ));
        if (!isCurrent()) return;
        if (requestedSessionId && !nextSessions.items.some((item) => item.sessionId === requestedSessionId)) {
          // A deep link may be older than the first page. Read only that exact,
          // visible, scoped owner; a missing/foreign response must never select a recent Chat.
          const record = await readRoute(requestedSessionId);
          if (!isCurrent()) return;
          // A stale link still shows the list and opens the first conversation; the host clears the address.
          if (record) nextSessions = { ...nextSessions, items: [...nextSessions.items, record] };
          else if (!renderedRouteSelection.applied) {
            routeSessionUnavailableRef.current?.(
              requestedSessionId,
              routeFallbackSessionId(selectedSessionIdRef.current, nextSessions, options),
            );
          }
        }
      } catch (error) {
        if (!isCurrent()) return;
        setFailedSidebarScope(renderedSidebarScope);
        throw error;
      }
      loadedSidebarPages.current.cursors = [undefined];
      setProjects(nextProjects);
      setSessions(nextSessions);
      setFailedSidebarScope(null);
      updateSidebarNextCursor(nextSessions.nextCursor ?? null);
      if (options.preserveSelection) return;
      // The URL admits the initial selection; it must not undo a later user
      // choice or fork when realtime/sidebar refreshes observe the same URL.
      const initialRouteSelection = renderedRouteSelection.applied ? undefined : requestedSessionId;
      if (requestedSessionId) renderedRouteSelection.applied = true;
      setSelectedSessionId((current) => {
        if (!isCurrent()) return current;
        return selectSidebarSession(current, nextSessions, options, initialRouteSelection);
      });
    },
    [
      historyView,
      input.routeSessionId,
      input.viewIdentity,
      renderedRouteSelection,
      renderedSidebarScope,
      searchQuery,
      setError,
      setSelectedSessionId,
      surfaceMode,
      updateSidebarNextCursor,
      workspaceId,
    ],
  );

  const openHistoricalWindow = useCallback(
    async (sessionId: string, hit: ChatSessionSearchHitRecord) => {
      const gatewayCurrent = gatewayScopeCurrent();
      const generation = ++historicalWindowGenerationRef.current;
      const ownsWindow = () => sidebarMounted.current && generation === historicalWindowGenerationRef.current;
      const current = () => ownsWindow() && gatewayCurrent();
      historicalContinuationGenerationRef.current += 1;
      const target = { workspaceId, sessionId };
      setHistoricalWindowTarget(target);
      setHistoricalWindow(null);
      setHistoricalWindowError(null);
      setHistoricalContinuationError(null);
      setHistoricalContinuationLoading(null);
      if (hit.workspaceId !== workspaceId || hit.sessionId !== sessionId) {
        setHistoricalWindowError("Search result identity does not belong to the selected workspace and conversation");
        setHistoricalWindowLoading(false);
        return false;
      }
      setHistoricalWindowLoading(true);
      try {
        const { readHistoricalWindow } = await loadChatHistoryCode();
        if (!current()) return false;
        const nextWindow = await readHistoricalWindow(hit);
        if (!current()) return false;
        setHistoricalWindow(nextWindow);
        return true;
      } catch (error) {
        if (!current()) return false;
        setHistoricalWindowError(error instanceof Error ? error.message : "Historical message could not be loaded");
        return false;
      } finally {
        if (ownsWindow()) {
          setHistoricalWindowLoading(false);
        }
      }
    },
    [workspaceId],
  );

  const returnToLatest = useCallback(() => {
    historicalWindowGenerationRef.current += 1;
    historicalContinuationGenerationRef.current += 1;
    setHistoricalWindow(null);
    setHistoricalWindowTarget(null);
    setHistoricalWindowError(null);
    setHistoricalWindowLoading(false);
    setHistoricalContinuationLoading(null);
    setHistoricalContinuationError(null);
  }, []);

  const loadHistoricalContinuation = useCallback(
    async (direction: "older" | "newer") => {
      const target = historicalWindowTarget;
      const currentWindow = historicalWindow;
      const cursor = direction === "older" ? currentWindow?.olderCursor : currentWindow?.newerCursor;
      if (!target || currentWindow?.anchor.state !== "found" || !cursor) return false;
      const generation = ++historicalContinuationGenerationRef.current;
      const gatewayCurrent = gatewayScopeCurrent();
      const ownsContinuation = () =>
        sidebarMounted.current && generation === historicalContinuationGenerationRef.current;
      const current = () => ownsContinuation() && gatewayCurrent();
      setHistoricalContinuationLoading(direction);
      setHistoricalContinuationError(null);
      try {
        const { readHistoricalContinuation, mergeHistoricalContinuation } = await loadChatHistoryCode();
        if (!current()) return false;
        const page = await readHistoricalContinuation(target, direction, cursor);
        if (!current()) return false;
        setHistoricalWindow((active) => mergeHistoricalContinuation(active, currentWindow, page, direction, target));
        return true;
      } catch (error) {
        if (!current()) return false;
        setHistoricalContinuationError(error instanceof Error ? error.message : "Historical continuation failed");
        return false;
      } finally {
        if (ownsContinuation()) {
          setHistoricalContinuationLoading(null);
        }
      }
    },
    [historicalWindow, historicalWindowTarget],
  );

  useEffect(() => {
    if (
      historicalWindowTarget &&
      (historicalWindowTarget.workspaceId !== workspaceId || historicalWindowTarget.sessionId !== selectedSessionId)
    ) {
      returnToLatest();
    }
  }, [historicalWindowTarget, returnToLatest, selectedSessionId, workspaceId]);

  const reconciledActivity = useRef("");
  // Primitive reconcile key derived in render, so the effect depends on values rather than per-render turn objects.
  const activityReconcileKey = sidebarActivityReconcileKey(thread, sessions, selectedSessionId, sidebarScopeKey);
  useEffect(() => {
    if (activityReconcileKey === null) return;
    const key = activityReconcileKey;
    if (reconciledActivity.current === key) return;
    reconciledActivity.current = key;
    // Stream/thread settlement invalidates the batched projection; only its canonical reread can change the rail/header.
    void loadSidebar(undefined, { bypassCache: true, reconcileLoadedRange: true }).catch((cause: Error) => {
      if (sidebarMounted.current && sidebarScope.current === renderedSidebarScope) setError(cause.message);
    });
  }, [activityReconcileKey, loadSidebar, setError, renderedSidebarScope]);

  const catalogScopeKey = JSON.stringify([
    getGatewayApiBaseUrl(),
    getGatewayCallerScope(),
    getGatewayCallerScopeRevision(),
    getGatewayAccessRevision(),
    workspaceId,
    input.viewIdentity,
  ]);
  const catalogScope = useRef({ key: catalogScopeKey, evidenceRequested: false });
  if (catalogScope.current.key !== catalogScopeKey)
    catalogScope.current = { key: catalogScopeKey, evidenceRequested: false };
  const renderedCatalogScope = catalogScope.current;
  if (input.catalogEnabled !== false) renderedCatalogScope.evidenceRequested = true;
  const includeCatalogEvidence = renderedCatalogScope.evidenceRequested;
  const catalogGeneration = useRef(0);
  useEffect(() => {
    setCommandCatalog([]);
    setInstalledSkills([]);
    setMcpServers([]);
    setMcpTemplates([]);
  }, [renderedCatalogScope]);
  const loadRuntimeCatalog = useCallback(async () => {
    const generation = ++catalogGeneration.current;
    const gatewayCurrent = gatewayScopeCurrent();
    const { runtimeSettings, commands, skills, servers, templates } = await getDevBootstrapPromise(
      runtimeCatalogBootstrapCache,
      JSON.stringify([renderedCatalogScope.key, includeCatalogEvidence]),
      async () => {
        const [runtimeSettings, evidence] = await Promise.all([
          fetchSettings(),
          includeCatalogEvidence
            ? loadChatSessionEvidenceCode().then(({ readRuntimeCatalogEvidence }) =>
                gatewayCurrent() ? readRuntimeCatalogEvidence() : EMPTY_CATALOG,
              )
            : EMPTY_CATALOG,
        ]);
        return { runtimeSettings, ...evidence };
      },
    );
    if (
      generation !== catalogGeneration.current ||
      !sidebarMounted.current ||
      catalogScope.current !== renderedCatalogScope ||
      !gatewayCurrent()
    )
      return;
    setSettings(runtimeSettings);
    setCommandCatalog(commands.items);
    setInstalledSkills(skills.items);
    setMcpServers(servers.items);
    setMcpTemplates(templates.items);
  }, [renderedCatalogScope, includeCatalogEvidence]);

  useEffect(() => {
    if (!runtimeLlmConfig) {
      return;
    }
    setSettings((current) => (current ? { ...current, llm: runtimeLlmConfig } : current));
  }, [runtimeLlmConfig]);

  // Start the full read only after the recent conversation has committed. Reuse
  // normal stream reconciliation so a late response cannot undo local edits.
  useEffect(() => {
    if (!pendingHistoryId) return;
    const sessionId = pendingHistoryId;
    const gatewayCurrent = gatewayScopeCurrent();
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && gatewayCurrent() && selectedSessionIdRef.current === sessionId;
    void loadChatHistoryCode()
      .then(({ reconcilePendingHistory }) =>
        reconcilePendingHistory(
          sessionId,
          controller.signal,
          current,
          messageMutationVersionRef,
          applyFetchedThreadRef,
        ),
      )
      .catch(() => {
        if (current()) setHistoryError("Older messages could not be loaded. Reopen the conversation to retry.");
      });
    return () => {
      controller.abort();
      setHistoryError(null);
    };
  }, [pendingHistoryId, applyFetchedThreadRef, messageMutationVersionRef]);

  const loadSessionCoreStateInternal = useCallback(
    async (sessionId: string, options: ChatCoreLoadOptions = {}) => {
      const background = options.background ?? false;
      // A background refresh for a conversation that is no longer shown must not supersede the
      // shown one's load. Foreground loads are never pre-filtered: a caller may select a session
      // and load it in the same tick, before the selection has rendered.
      if (background && sessionId !== selectedSessionIdRef.current) return false;
      const generation = ++loadCoreGenerationRef.current;
      const includeThread = options.includeThread ?? true;
      const messageVersionAtStart = includeThread ? messageMutationVersionRef.current : null;
      if (!background) {
        setMessagesLoading(true);
      }
      try {
        const core = await fetchChatSessionCoreState(sessionId, {
          includeThread,
          initialWindow: !background && options.initialWindow,
          signal: options.signal,
        });
        if (core.sessionId !== sessionId || (includeThread && (!core.thread || core.thread.sessionId !== sessionId))) {
          throw new Error("Conversation core state did not match the requested session.");
        }
        const nextThread = core.thread;
        const nextBinding = { item: core.binding };
        const nextPrefs = core.prefs;
        if (
          options.signal?.aborted ||
          generation !== loadCoreGenerationRef.current ||
          sessionId !== selectedSessionIdRef.current
        )
          return false;
        if (nextThread) {
          applyFetchedThreadRef.current(nextThread, messageVersionAtStart);
        }
        setBinding(nextBinding.item);
        setPrefs(nextPrefs);
        return true;
      } finally {
        // Only the newest load may clear the shared loading flag: a superseded
        // foreground load settling late must not hide the spinner while the
        // load that superseded it is still in flight. The newest generation
        // always clears when it settles -- even a background one, so a
        // foreground load superseded by a background refresh can never strand
        // the spinner on (clearing an already-false flag is harmless).
        if (generation === loadCoreGenerationRef.current) {
          setMessagesLoading(false);
        }
      }
    },
    [applyFetchedThreadRef, messageMutationVersionRef],
  );

  const loadSessionCoreState = useCallback(
    async (sessionId: string, options: ChatCoreLoadOptions = {}) => {
      await loadSessionCoreStateInternal(sessionId, options);
    },
    [loadSessionCoreStateInternal],
  );

  const loadSessionSecondaryState = useCallback(
    async (sessionId: string, options: ChatSecondaryLoadOptions = {}) => {
      const background = options.background ?? false;
      // Same fence as the core loader: only foreground loads may target a session not yet shown.
      if (
        secondaryScope.current !== renderedSecondaryScope ||
        (background && sessionId !== selectedSessionIdRef.current)
      )
        return;
      const generation = ++loadSecondaryGenerationRef.current;
      const selectedAtStart = selectedSessionIdRef.current;
      const gatewayCurrent = gatewayScopeCurrent();
      const isLatest = () => sidebarMounted.current && generation === loadSecondaryGenerationRef.current;
      const stillOwnsRead = () => isLatest() && secondaryScope.current === renderedSecondaryScope && gatewayCurrent();
      if (!background) {
        setSecondaryLoading(true);
      }
      try {
        const { readSessionEvidence } = await loadChatSessionEvidenceCode();
        if (
          !stillOwnsRead() ||
          (sessionId !== selectedSessionIdRef.current && selectedAtStart !== selectedSessionIdRef.current)
        )
          return;
        const { proactive, runs, memory, specialists, artifacts, attachments } = await readSessionEvidence(sessionId);
        if (!stillOwnsRead() || sessionId !== selectedSessionIdRef.current) return;
        setProactiveStatus(proactive.policy);
        setProactiveRuns(runs.items);
        setLearnedMemory(memory.items);
        setSpecialistCandidates(specialists.items);
        setGeneratedArtifacts(artifacts);
        setThreadKnowledgeAttachments(attachments);
      } catch (error) {
        if (stillOwnsRead()) throw error;
      } finally {
        if (isLatest()) {
          setSecondaryLoading(false);
        }
      }
    },
    [renderedSecondaryScope],
  );

  const loadSessionState = useCallback(
    async (sessionId: string, options: ChatSessionLoadOptions = {}) => {
      const { background = false, deferSecondary = false } = options;
      const coreLoaded = await loadSessionCoreStateInternal(sessionId, options);
      if (!coreLoaded) {
        return;
      }
      if (secondaryOwner.current !== undefined) return;
      if (deferSecondary) {
        void loadSessionSecondaryState(sessionId, { background: false }).catch((err: Error) => setError(err.message));
        return;
      }
      await loadSessionSecondaryState(sessionId, { background });
    },
    [loadSessionCoreStateInternal, loadSessionSecondaryState, setError],
  );

  const refreshViewState = useCallback(
    async (options: ChatViewRefreshOptions = {}) => {
      if (!initializedRef.current) {
        return;
      }
      const shouldRefreshSidebar = options.refreshSidebar ?? true;
      const refreshSession = options.refreshSession ?? "light";
      const showIndicator = options.showIndicator ?? false;
      if (!shouldRefreshSidebar && refreshSession === "none") {
        return;
      }
      if (showIndicator) {
        setIsRefreshing(true);
      }
      try {
        recordChatRefreshPhase(
          chatViewRefreshPhase("plan_applied", selectedSessionId, shouldRefreshSidebar, refreshSession),
        );
        if (shouldRefreshSidebar) {
          await loadSidebar(undefined, {
            bypassCache: true,
            reconcileLoadedRange: loadedSidebarPages.current.cursors.length > 1,
          });
        }
        if (selectedSessionId && refreshSession !== "none") {
          if (refreshSession === "full") {
            await loadSessionState(selectedSessionId, { background: true, includeThread: true });
            if (secondaryOwner.current === true)
              await loadSessionSecondaryState(selectedSessionId, { background: true });
          } else {
            if (secondaryOwner.current !== false)
              await loadSessionSecondaryState(selectedSessionId, { background: true });
          }
        }
        recordChatRefreshPhase(
          chatViewRefreshPhase("plan_completed", selectedSessionId, shouldRefreshSidebar, refreshSession),
        );
      } catch (err) {
        setError((err as Error).message);
      } finally {
        if (showIndicator) {
          setIsRefreshing(false);
        }
      }
    },
    [loadSessionSecondaryState, loadSessionState, loadSidebar, selectedSessionId, setError],
  );

  useEffect(() => {
    const key = [renderedSidebarScope, surfaceMode, workspaceId];
    if (
      sidebarLoadRef.current?.key[0] === renderedSidebarScope &&
      input.routeSessionId?.trim() &&
      !renderedRouteSelection.applied
    ) {
      let cancelled = false;
      void loadSidebar(undefined, { routeOnly: true }).catch((err: Error) => !cancelled && setError(err.message));
      return () => {
        cancelled = true;
      };
    }
    if (retainedReloadMode(sidebarLoadRef.current, key) === "skip") return;
    let cancelled = false;
    const scope = JSON.stringify([workspaceId, surfaceMode]);
    // A sidebar search/history change must retain the mounted conversation,
    // composer and filter dialog. A new workspace still requires bootstrap.
    const needsBootstrap = initializedScopeRef.current !== scope;
    setLoading(needsBootstrap);
    if (needsBootstrap) initializedRef.current = false;
    void loadSidebar()
      .then(() => {
        if (cancelled) return;
        setError(null);
        sidebarLoadRef.current = { key, at: Date.now() };
      })
      .catch((err: Error) => !cancelled && setError(err.message))
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          initializedRef.current = true;
          initializedScopeRef.current = scope;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    loadSidebar,
    input.routeSessionId,
    renderedSidebarScope,
    renderedRouteSelection,
    setError,
    surfaceMode,
    workspaceId,
  ]);

  // Runtime command, skill and MCP catalogs must not gate conversation discovery.
  // Refresh them independently so a slow catalog also cannot delay sidebar searches.
  useEffect(() => {
    const key = [loadRuntimeCatalog, surfaceMode, workspaceId];
    if (retainedReloadMode(catalogLoadRef.current, key) === "skip") return;
    let cancelled = false;
    void loadRuntimeCatalog()
      .then(() => {
        if (!cancelled) catalogLoadRef.current = { key, at: Date.now() };
      })
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [loadRuntimeCatalog, setError, surfaceMode, workspaceId]);

  useEffect(() => {
    if (!loading) {
      refreshSubscriptionStartedAtRef.current = Date.now();
    }
  }, [loading]);

  useRefreshSubscription(
    "chat",
    async (signal) => {
      const ignored = ignoredPrebootstrapRefreshDiagnostic(signal, refreshSubscriptionStartedAtRef.current);
      if (ignored) {
        recordClientDiagnostic(ignored);
        return;
      }
      const now = Date.now();
      const plan = resolveChatRefreshPlan(
        signal,
        now - lastLocalPrefMutationAtRef.current < 2500,
        thread?.sessionId === selectedSessionId &&
          thread.turns.some((turn) => CHAT_TURN_ACTIVE_STATUSES.some((status) => status === turn.trace.status)),
        selectedSessionId,
      );
      recordChatRefreshPhase({
        phase: "plan_resolved",
        sessionId: selectedSessionId,
        signal,
        plan,
        context: {
          recentLocalPrefMutation: now - lastLocalPrefMutationAtRef.current < 2500,
        },
      });
      await refreshViewState({
        ...plan,
        showIndicator: false,
      });
    },
    {
      enabled: !loading,
      coalesceMs: 800,
      signalPriority: (signal) => {
        // Another conversation's event ranks below one about the open conversation in a shared batch.
        const plan = resolveChatRefreshPlan(signal, false, false, selectedSessionId);
        return sidebarRefreshPriority(plan);
      },
      staleMs: 120_000,
      pollIntervalMs: 60_000,
    },
  );

  useEffect(() => {
    if (!selectedSessionId) {
      loadCoreGenerationRef.current += 1;
      loadSecondaryGenerationRef.current += 1;
      clearSessionScopedState();
      lastLoadedSessionIdRef.current = null;
      sessionLoadRef.current = null;
      return;
    }
    const key = [selectedSessionId, loadSessionState];
    if (lastLoadedSessionIdRef.current !== selectedSessionId) {
      // A different conversation: retire every load begun for the previous one and forget what was
      // loaded, so a quick switch back (X → Y → X) loads again instead of skipping onto a cleared view.
      loadCoreGenerationRef.current += 1;
      loadSecondaryGenerationRef.current += 1;
      clearSessionScopedState();
      lastLoadedSessionIdRef.current = selectedSessionId;
      sessionLoadRef.current = null;
    }
    // The skip applies only when the last completed load is of the conversation shown now.
    const mode = retainedReloadMode(sessionLoadRef.current, key);
    if (mode === "skip") return;
    // An older load of the same session refreshes in the background and keeps what is shown.
    const background = mode === "background";
    // A signal also keeps a quick return to the same chat from joining the previous view's GET.
    const controller = new AbortController();
    void loadSessionState(selectedSessionId, {
      background,
      signal: controller.signal,
      initialWindow: !background,
      deferSecondary: !background,
    })
      .then(() => {
        if (!controller.signal.aborted) sessionLoadRef.current = { key, at: Date.now() };
      })
      .catch((err: Error) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [clearSessionScopedState, loadSessionState, selectedSessionId, setError]);

  useEffect(() => {
    if (input.secondaryEnabled !== true || !selectedSessionId || thread?.sessionId !== selectedSessionId) return;
    void loadSessionSecondaryState(selectedSessionId).catch((error: Error) => setError(error.message));
  }, [input.secondaryEnabled, selectedSessionId, thread?.sessionId, loadSessionSecondaryState, setError]);

  return {
    projects,
    setProjects,
    sessions,
    setSessions,
    thread,
    setThread,
    historyError: pendingHistoryId ? historyError : null,
    prefs,
    setPrefs,
    binding,
    setBinding,
    generatedArtifacts,
    setGeneratedArtifacts,
    threadKnowledgeAttachments,
    setThreadKnowledgeAttachments,
    settings,
    setSettings,
    commandCatalog,
    proactiveStatus,
    setProactiveStatus,
    proactiveRuns,
    setProactiveRuns,
    learnedMemory,
    setLearnedMemory,
    specialistCandidates,
    setSpecialistCandidates,
    installedSkills,
    setInstalledSkills,
    mcpServers,
    setMcpServers,
    mcpTemplates,
    setMcpTemplates,
    loading,
    isRefreshing,
    messagesLoading,
    secondaryLoading,
    sidebarNextCursor,
    sidebarReadFailed: failedSidebarScope === renderedSidebarScope,
    sidebarLoadingMore,
    historicalWindow,
    historicalWindowLoading,
    historicalWindowError,
    historicalWindowGenerationRef,
    contextMutationReadOnly:
      historicalWindowTarget?.workspaceId === workspaceId &&
      historicalWindowTarget.sessionId === selectedSessionId &&
      Boolean(historicalWindow || historicalWindowLoading || historicalWindowError),
    historicalWindowTarget,
    historicalContinuationLoading,
    historicalContinuationError,
    loadSidebar,
    openHistoricalWindow,
    returnToLatest,
    loadHistoricalContinuation,
    loadRuntimeCatalog,
    loadSessionCoreState,
    loadSessionSecondaryState,
    loadSessionState,
    refreshViewState,
  };
}
