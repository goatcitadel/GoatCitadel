import {
  hasUnsettledChatContextMutation,
  CHAT_CONTEXT_RELOAD_NOTE,
} from "@goatcitadel/mission-control-shared/state/scoped-operation-attempts";
import type { SheetOwner, ReloadReview, SheetProps } from "./sheet-owner-types";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { registerCockpitSheetBack } from "../app/cockpit-back-guard";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { useAccessBoundReview } from "@goatcitadel/mission-control-shared/hooks/use-access-bound-review";

import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import {
  getGatewayAccessRevision,
  getGatewayCallerScopeRevision,
  subscribeGatewayAccessChange,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { PendingDialog } from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { readCockpitHistory, subscribeCockpitHistory } from "../app/cockpit-history";
import { cn } from "../lib/cn";
import { SheetVisibility } from "./sheet-visibility";
import { Dialog } from "./Dialog";
import { Button } from "./Button";

import { loadDrawer, readLoadedDrawer, type DrawerContent } from "./sheet-drawer-code";

type PendingFocus = { owner: SheetOwner; node: HTMLElement; kind?: "close" | "panel" };

export function Sheet({
  open,
  onOpenChange,
  title,
  headerAction,
  children,
  sideOnDesktop = false,
  navigation = false,
  onCloseAutoFocus,
  closeLabel = "Close sheet",
  backNavigation,
  contentClassName,
}: SheetProps) {
  const visible = useContext(SheetVisibility);
  const isDesktop = useMediaQuery(RESPONSIVE_QUERIES.abovePhone);
  const close = useRef(onOpenChange);
  close.current = onOpenChange;
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return registerCockpitSheetBack(() => close.current(false));
  }, [open]);
  const side = sideOnDesktop && isDesktop;
  const caller = useSyncExternalStore(
    subscribeGatewayCallerScope,
    getGatewayCallerScopeRevision,
    getGatewayCallerScopeRevision,
  );
  const access = useSyncExternalStore(subscribeGatewayAccessChange, getGatewayAccessRevision, getGatewayAccessRevision);
  const history = useSyncExternalStore(subscribeCockpitHistory, readCockpitHistory, () => "server");
  const gateway = getGatewayApiBaseUrl();
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const scope = JSON.stringify([gateway, caller, access, activeCitadelId, activeWorkspaceId, title, open]);
  const owner = useMemo<SheetOwner>(() => ({ scope }), [scope]);
  const committedOwner = useRef(owner),
    committedChildren = useRef(children),
    mounted = useRef(true);
  const pendingHost = useRef<HTMLElement | null>(null),
    pendingFocus = useRef<PendingFocus | undefined>(undefined);
  const sdkClose = useRef<HTMLButtonElement>(null),
    drawerCommitted = useRef(Boolean(readLoadedDrawer())),
    pendingHandoff = useRef(false);
  // The exiting panel can remain mounted for the slide-out. Release its focus as soon as the trap is inactive,
  // unless the caller owns the handoff or the user has already moved to another control.
  useEffect(() => {
    if (open || onCloseAutoFocus || !trigger.current?.isConnected) return;
    if (sdkClose.current?.closest("[data-vaul-drawer]")?.contains(document.activeElement)) {
      trigger.current.focus({ preventScroll: true });
    }
  }, [open, onCloseAutoFocus]);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const activeReview = useRef<ReloadReview | undefined>(undefined),
    returnFocus = useRef<ReloadReview | undefined>(undefined);
  const [code, setCode] = useState(readLoadedDrawer);
  const [failedOwner, setFailedOwner] = useState<SheetOwner>();
  const [review, setReview] = useState<ReloadReview>();
  const activation = useRef<PendingFocus | undefined>(undefined);
  const [activationPending, setActivationPending] = useState(false);
  const current = useCallback(
    () =>
      mounted.current &&
      committedOwner.current === owner &&
      getGatewayApiBaseUrl() === gateway &&
      getGatewayCallerScopeRevision() === caller &&
      getGatewayAccessRevision() === access,
    [owner, gateway, caller, access],
  );
  const failed = failedOwner === owner;
  const currentReview = (saved: ReloadReview) =>
    saved.owner === owner &&
    current() &&
    committedChildren.current === saved.children &&
    readCockpitHistory() === saved.history &&
    window.location.href === saved.url;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeReview.current = undefined;
      returnFocus.current = undefined;
      pendingFocus.current = undefined;
    };
  }, []);
  useLayoutEffect(() => {
    committedOwner.current = owner;
    committedChildren.current = children;
    activeReview.current = undefined;
    returnFocus.current = undefined;
    setReview(undefined);
  }, [owner, history, children]);
  const Drawer = activationPending ? undefined : code;
  pendingHandoff.current = Boolean(Drawer && open);
  const pendingAccess = useAccessBoundReview(open && !Drawer, () => {
    if (current()) onOpenChange(false);
  });
  useLayoutEffect(() => {
    drawerCommitted.current = Boolean(Drawer && open);
  }, [Drawer, open]);
  useLayoutEffect(() => {
    activation.current = undefined;
    setActivationPending(false);
  }, [owner]);
  useEffect(() => {
    if (!open || code) return;
    let active = true;
    void loadDrawer().then(
      (sdk) => {
        if (active && current()) setCode(() => sdk);
      },
      () => {
        if (active && current()) setFailedOwner(owner);
      },
    );
    return () => {
      active = false;
    };
  }, [open, code, owner, current]);
  useEffect(() => {
    if (!open || Drawer || failed) return;
    let activationTimer: ReturnType<typeof setTimeout> | undefined;
    const clearActivationTimer = () => {
      if (activationTimer !== undefined) {
        clearTimeout(activationTimer);
        activationTimer = undefined;
      }
    };
    const focus = (event: FocusEvent) => {
      const node = event.target;
      // A focus trap may synchronously redirect the event target. Follow actual current focus.
      if (node !== document.activeElement) return;
      if (
        node instanceof HTMLElement &&
        pendingHost.current?.contains(node) &&
        current() &&
        (node.getAttribute("aria-label") === closeLabel || node === pendingHost.current)
      ) {
        pendingFocus.current = { owner, node, kind: node === pendingHost.current ? "panel" : "close" };
        if (activation.current && activation.current.node !== node) releaseActivation();
      } else if (!(node === document.body && pendingFocus.current && !pendingFocus.current.node.isConnected)) {
        pendingFocus.current = undefined;
        releaseActivation();
      }
    };
    const ownedClose = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>(`button[aria-label="${CSS.escape(closeLabel)}"]`) : null;
    const releaseActivation = (saved = activation.current) => {
      if (!saved || activation.current !== saved) return;
      clearActivationTimer();
      activation.current = undefined;
      setActivationPending(false);
    };
    const pointer = (event: PointerEvent) => {
      const node = ownedClose(event.target);
      if (event.button === 0 && node && pendingHost.current?.contains(node) && current()) {
        activation.current = { owner, node };
        setActivationPending(true);
      } else {
        pendingFocus.current = undefined;
        releaseActivation();
      }
    };
    const pointerEnd = (event: PointerEvent) => {
      if (event.type === "pointercancel" || ownedClose(event.target) !== activation.current?.node) releaseActivation();
      // An inside release keeps the actual native button through its following click.
    };
    const key = (event: KeyboardEvent) => {
      const node = ownedClose(event.target);
      if (
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "Enter" || event.key === " ") &&
        node &&
        pendingHost.current?.contains(node) &&
        current()
      ) {
        activation.current = { owner, node };
        setActivationPending(true);
      } else if (event.key === "Escape") releaseActivation();
    };
    const keyEnd = (event: KeyboardEvent) => {
      const saved = activation.current;
      if (!saved) return;
      if (ownedClose(event.target) !== saved.node || (event.key !== "Enter" && event.key !== " "))
        releaseActivation(saved);
      else
        queueMicrotask(() => {
          if (current() && event.defaultPrevented) releaseActivation(saved);
        });
    };
    const blur = () => {
      pendingFocus.current = undefined;
      releaseActivation();
    };
    const click = (event: MouseEvent) => {
      const saved = activation.current;
      if (saved && ownedClose(event.target) === saved.node) {
        // Native capture-listener microtasks can run before React dispatches Close.
        // Keep the actual button until its whole native event has completed.
        clearActivationTimer();
        activationTimer = setTimeout(() => {
          activationTimer = undefined;
          if (current() && activation.current === saved) releaseActivation(saved);
        }, 0);
      }
    };
    document.addEventListener("focusin", focus);
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("pointerup", pointerEnd, true);
    document.addEventListener("pointercancel", pointerEnd, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("click", click, true);
    document.addEventListener("keyup", keyEnd);
    window.addEventListener("blur", blur);
    return () => {
      clearActivationTimer();
      document.removeEventListener("focusin", focus);
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("pointerup", pointerEnd, true);
      document.removeEventListener("pointercancel", pointerEnd, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keyup", keyEnd);
      window.removeEventListener("blur", blur);
    };
  }, [open, Drawer, failed, owner, current, closeLabel]);
  const handoffFocus: NonNullable<ComponentProps<DrawerContent>["onOpenAutoFocus"]> = (event) => {
    const saved = pendingFocus.current;
    pendingFocus.current = undefined;
    pendingHost.current = null;
    if (saved?.owner === owner && current() && !saved.node.isConnected && document.activeElement === document.body) {
      event.preventDefault();
      if (saved.kind === "panel" && event.target instanceof HTMLElement) event.target.focus({ preventScroll: true });
      else sdkClose.current?.focus({ preventScroll: true });
    }
  };
  const closeReview = (saved: ReloadReview | undefined) => {
    if (!saved || activeReview.current !== saved) return;
    activeReview.current = undefined;
    setReview((value) => (value === saved ? undefined : value));
  };
  const openReview = (button: HTMLButtonElement) => {
    if (!failed || !current() || activeReview.current) return;
    const saved = { owner, history: readCockpitHistory(), url: window.location.href, children, trigger: button };
    activeReview.current = saved;
    returnFocus.current = saved;
    setReview(saved);
  };
  const reload = (saved: ReloadReview | undefined) => {
    if (hasUnsettledChatContextMutation()) return;
    if (!saved || activeReview.current !== saved || !failed || !currentReview(saved)) return;
    activeReview.current = undefined;
    returnFocus.current = undefined;
    setReview((value) => (value === saved ? undefined : value));
    window.location.reload();
  };
  // A hidden Activity disconnects animation listeners before the exit animation can unmount the portal.
  if (!visible) return null;
  return (
    <>
      {Drawer ? (
        <Drawer
          open={open}
          onOpenChange={onOpenChange}
          onOpenAutoFocus={handoffFocus}
          onCloseAutoFocus={
            onCloseAutoFocus ??
            ((event) => {
              // A click on another page control while the sheet animates closed keeps its focus there.
              const active = document.activeElement;
              const kept =
                active instanceof HTMLElement && active !== document.body && !active.closest("[data-vaul-drawer]");
              if (kept || trigger.current?.isConnected) event.preventDefault();
              if (!kept && trigger.current?.isConnected) trigger.current.focus();
            })
          }
          sdkClose={sdkClose}
          closeLabel={closeLabel}
          backNavigation={backNavigation}
          title={title}
          headerAction={headerAction}
          side={side}
          navigation={navigation}
          contentClassName={contentClassName}
        >
          {children}
        </Drawer>
      ) : open && pendingAccess ? (
        <PendingDialog
          title={title}
          description={failed ? undefined : "Loading sheet controls…"}
          closeLabel={closeLabel}
          className={cn(
            "fixed m-0 w-full overflow-y-auto border-line bg-overlay p-4 text-fg backdrop:bg-scrim",
            navigation
              ? "cockpit-drawer inset-y-0 left-0 right-auto max-w-none"
              : side
                ? "inset-y-0 right-0 left-auto h-full max-h-full max-w-2xl border-l"
                : "cockpit-sheet cockpit-safe-bottom inset-x-0 top-auto bottom-0 max-w-none rounded-t-lg border",
            contentClassName,
          )}
          handoff={pendingHandoff}
          keepFocusForHandoff
          onDismiss={() => {
            if (current()) onOpenChange(false);
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            pendingHost.current = event.target instanceof HTMLElement ? event.target : null;
          }}
          onCloseAutoFocus={(event) => {
            if (drawerCommitted.current) return event.preventDefault();
            if (onCloseAutoFocus) return onCloseAutoFocus(event);
            if (trigger.current?.isConnected) {
              event.preventDefault();
              trigger.current.focus();
            }
          }}
        >
          {failed ? (
            <div role="alert" className="min-h-24 space-y-2 text-sm">
              <p>Sheet controls could not load. You can close the sheet and keep using Cockpit, or reload the app.</p>
              <Button size="sm" onClick={(event) => openReview(event.currentTarget)}>
                Reload app
              </Button>
            </div>
          ) : null}
        </PendingDialog>
      ) : null}
      <Dialog
        open={Boolean(review && failed && currentReview(review))}
        portalContainer={pendingHost.current}
        title="Reload app?"
        onOpenChange={(value) => {
          if (!value) closeReview(review);
        }}
        description="Reloading keeps recorded work. Unsent question answers and unsaved edits may be lost. Reloading does not submit an answer or an approval decision."
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (review && activeReview.current === review && currentReview(review))
            cancelButton.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const saved = returnFocus.current;
          returnFocus.current = undefined;
          if (
            saved &&
            currentReview(saved) &&
            saved.trigger.isConnected &&
            (document.activeElement === document.body || document.activeElement === saved.trigger)
          )
            saved.trigger.focus({ preventScroll: true });
        }}
      >
        <div className="flex justify-end gap-2">
          <Button ref={cancelButton} onClick={() => closeReview(review)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={hasUnsettledChatContextMutation() || !review || !currentReview(review)}
            title={hasUnsettledChatContextMutation() ? CHAT_CONTEXT_RELOAD_NOTE : undefined}
            onClick={() => reload(review)}
          >
            Reload app
          </Button>
        </div>
      </Dialog>
    </>
  );
}
