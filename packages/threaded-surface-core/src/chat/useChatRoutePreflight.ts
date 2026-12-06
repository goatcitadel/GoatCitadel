import type {
  ChatSessionPrefsRecord,
  RoutingPreflightAction,
  RoutingPreflightRequest,
  RoutingPreflightResult,
  ChatWorkspaceSnapshotRequest,
} from "@goatcitadel/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { preflightChatRoute } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import type { OutboundRequestPrefsSnapshot } from "./useChatSurfaceOrchestration";
import { rememberPreflight } from "./route-preflight-cache";

const PREFLIGHT_TTL_MS = 30_000;

function stableHash(value: unknown): string {
  return JSON.stringify(value);
}

function buildPreflightRequest(input: {
  action: RoutingPreflightAction;
  turnId?: string | null;
  content?: string;
  prefs: ChatSessionPrefsRecord | null;
  surfaceMode?: ChatSessionPrefsRecord["mode"];
  fullWebAccess?: boolean;
  requestPrefs?: OutboundRequestPrefsSnapshot;
  workspaceSnapshot?: ChatWorkspaceSnapshotRequest;
}): RoutingPreflightRequest {
  const prefsOverride = input.requestPrefs
    ? {
        mode: input.requestPrefs.mode,
        providerId: input.requestPrefs.providerId,
        model: input.requestPrefs.model,
        webMode: input.requestPrefs.webMode,
        memoryMode: input.requestPrefs.memoryMode,
        thinkingLevel: input.requestPrefs.thinkingLevel,
        speedMode: input.requestPrefs.speedMode,
        subagentPolicy: input.requestPrefs.subagentPolicy,
      }
    : input.prefs
      ? {
          mode: input.surfaceMode ?? input.prefs.mode,
          providerId: input.prefs.providerId,
          model: input.prefs.model,
          webMode: input.prefs.webMode,
          memoryMode: input.prefs.memoryMode,
          thinkingLevel: input.prefs.thinkingLevel,
          speedMode: input.prefs.speedMode,
          subagentPolicy: input.prefs.subagentPolicy,
        }
      : undefined;
  const fullWebAccess = input.requestPrefs?.fullWebAccess ?? input.fullWebAccess;
  return {
    action: input.action,
    turnId: input.turnId ?? undefined,
    content: input.content?.trim() || undefined,
    workspaceSnapshot: input.workspaceSnapshot,
    // A singular override would replace the Gateway's saved backup chain.
    ...(input.prefs?.providerFallbacks === undefined
      ? { providerFallback: input.prefs?.providerFallback ?? null }
      : {}),
    prefsOverride,
    ...(fullWebAccess === undefined ? {} : { fullWebAccess }),
  };
}

export function useChatRoutePreflight(input: {
  sessionId: string | null;
  prefs: ChatSessionPrefsRecord | null;
  content?: string;
  surfaceMode?: ChatSessionPrefsRecord["mode"];
  fullWebAccess?: boolean;
  displayAction: RoutingPreflightAction;
  displayTurnId?: string | null;
  enabled?: boolean;
  workspaceSnapshot?: ChatWorkspaceSnapshotRequest;
}) {
  const {
    sessionId,
    prefs,
    content,
    surfaceMode,
    fullWebAccess,
    displayAction,
    displayTurnId,
    enabled = true,
    workspaceSnapshot,
  } = input;
  const cacheRef = useRef(new Map<string, { fetchedAt: number; result: RoutingPreflightResult }>());
  const [held, setHeld] = useState<{ scope: string; value: RoutingPreflightResult } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const displayRequest = useMemo(
    () =>
      sessionId
        ? buildPreflightRequest({
            action: displayAction,
            turnId: displayTurnId,
            content,
            prefs,
            surfaceMode,
            fullWebAccess,
            workspaceSnapshot,
          })
        : null,
    [content, displayAction, displayTurnId, fullWebAccess, prefs, sessionId, surfaceMode, workspaceSnapshot],
  );
  const savedBackupsKey = stableHash(prefs?.providerFallbacks ?? null);
  const preflightKey = useCallback(
    (targetSessionId: string, request: RoutingPreflightRequest) =>
      `${targetSessionId}:${savedBackupsKey}:${stableHash(request)}`,
    [savedBackupsKey],
  );
  const displayScope = useMemo(
    () => (sessionId && displayRequest ? preflightKey(sessionId, { ...displayRequest, content: undefined }) : null),
    [displayRequest, preflightKey, sessionId],
  );
  const displayKey = useMemo(
    () => (sessionId && displayRequest ? preflightKey(sessionId, displayRequest) : null),
    [displayRequest, preflightKey, sessionId],
  );

  const fetchPreflight = useCallback(
    async (request: RoutingPreflightRequest, options: { force?: boolean; sessionId: string }) => {
      const targetSessionId = options.sessionId;
      const cacheKey = preflightKey(targetSessionId, request);
      const cached = cacheRef.current.get(cacheKey);
      if (!options?.force && cached && Date.now() - cached.fetchedAt < PREFLIGHT_TTL_MS) {
        return cached.result;
      }
      const next = await preflightChatRoute(targetSessionId, request, {
        originSurface: request.prefsOverride?.mode,
      });
      const now = Date.now();
      rememberPreflight(cacheRef.current, cacheKey, { fetchedAt: now, result: next }, now, PREFLIGHT_TTL_MS);
      return next;
    },
    [preflightKey],
  );

  useEffect(() => {
    const displaySessionId = sessionId;
    if (!displayRequest || !displayKey || !displayScope || !enabled || !displaySessionId) {
      setHeld(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    // A new draft in the same session keeps the last result on screen while loading is true.
    setError(null);
    setLoading(true);
    const fetchDisplayPreflight = () => {
      void fetchPreflight(displayRequest, { sessionId: displaySessionId })
        .then((next) => {
          if (cancelled) {
            return;
          }
          setHeld({ scope: displayScope, value: next });
          setError(null);
        })
        .catch((cause) => {
          if (cancelled) {
            return;
          }
          // A failed check must not leave the previous result standing as if it were current.
          setHeld(null);
          setError(describeApiError(cause).summary);
        })
        .finally(() => {
          if (!cancelled) {
            setLoading(false);
          }
        });
    };
    const debounce = displayRequest.content ? setTimeout(fetchDisplayPreflight, 250) : undefined;
    if (!debounce) {
      fetchDisplayPreflight();
    }
    return () => {
      cancelled = true;
      if (debounce) {
        clearTimeout(debounce);
      }
    };
  }, [displayKey, displayRequest, displayScope, enabled, fetchPreflight, sessionId]);

  const ensureFreshPreflight = useCallback(
    async (override: {
      action: RoutingPreflightAction;
      turnId?: string | null;
      content?: string;
      sessionId?: string | null;
      requestPrefs?: OutboundRequestPrefsSnapshot;
      workspaceSnapshot?: ChatWorkspaceSnapshotRequest;
      force?: boolean;
    }) => {
      const targetSessionId = override.sessionId ?? sessionId;
      if (!targetSessionId) {
        return null;
      }
      const request = buildPreflightRequest({
        action: override.action,
        turnId: override.turnId,
        content: override.content,
        prefs,
        surfaceMode,
        fullWebAccess,
        requestPrefs: override.requestPrefs,
        workspaceSnapshot: override.workspaceSnapshot ?? (override.action === "send" ? workspaceSnapshot : undefined),
      });
      const cacheKey = preflightKey(targetSessionId, request);
      const cached = cacheRef.current.get(cacheKey);
      const stale = !cached || Date.now() - cached.fetchedAt >= PREFLIGHT_TTL_MS;
      const next = await fetchPreflight(request, { force: override.force || stale, sessionId: targetSessionId });
      if (displayScope && displayKey === cacheKey) {
        setHeld({ scope: displayScope, value: next });
        setError(null);
      }
      return next;
    },
    [
      displayKey,
      displayScope,
      fetchPreflight,
      fullWebAccess,
      preflightKey,
      prefs,
      sessionId,
      surfaceMode,
      workspaceSnapshot,
    ],
  );

  // What the held result was read for: the session and everything in the request except the draft text.
  // It is shown across draft text changes only, never for a different model, tools or session.
  const result = held && held.scope === displayScope ? held.value : null;
  const resultHash = useMemo(() => (result ? stableHash(result) : null), [result]);

  return {
    result,
    resultHash,
    loading,
    error,
    ensureFreshPreflight,
  };
}
