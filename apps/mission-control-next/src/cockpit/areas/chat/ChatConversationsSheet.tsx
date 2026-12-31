import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { ConversationSearch } from "../../app/conversation-sidebar";
import { MORE_DESTINATIONS } from "../../app/area-navigation";
import { afterCockpitSheetsClose } from "../../app/cockpit-back-guard";
import { ScopeSwitcher } from "../../app/ScopeSwitcher";
import { CitadelMark } from "../../ui/CitadelMark";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { DrawerWorkspace } from "./DrawerWorkspace";
import { ProjectNavigation } from "./ProjectNavigation";
import { Sheet } from "../../ui/Sheet";
import { DeferredSheetTrigger } from "../../ui/use-sheet-trigger";
import type { ChatProjectFilterOption } from "./ChatConversationFilters";
import { NewConversationButton } from "./NewConversationButton";
import { ConversationListPanel, type ConversationListMessaging } from "./ConversationListPanel";

/**
 * Below the desktop rail, the header's Conversations button opens this sheet: the same list, filters and history
 * actions as the rail, as buttons rather than options of a native select. Choosing or starting a conversation closes it.
 */
export function ChatConversationsSheet({
  open,
  onOpenChange,
  rail,
  projectOptions,
  onOpenProjects,
  onRetryHistory,
  messaging,
  shownSessionId,
  unsentSessionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rail: MissionThreadedRenderSurfaceInput["sessionRail"];
  projectOptions?: readonly ChatProjectFilterOption[];
  onOpenProjects?: () => void;
  onRetryHistory?: () => void;
  messaging?: ConversationListMessaging;
  shownSessionId?: string | null;
  unsentSessionId?: string | null;
}) {
  // Mount the picker only on first use. Keep it through dismissal so it can restore focus.
  const [scopeOpen, setScopeOpen] = useState<boolean>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const opener = useContext(DeferredSheetTrigger)?.controls.trigger;
  const search = useContext(ConversationSearch);
  useLayoutEffect(() => {
    const button = document.activeElement instanceof HTMLButtonElement ? document.activeElement : opener?.current;
    if (open && button instanceof HTMLButtonElement) trigger.current = button;
  }, [open, opener]);
  const close = () => onOpenChange(false);
  const handoff = (show: () => void) => {
    if (!afterCockpitSheetsClose(show)) {
      close();
      show();
    }
  };
  return (
    <>
      <Sheet
        navigation
        open={open}
        onOpenChange={onOpenChange}
        title="Conversations"
        headerAction={
          <div className="flex min-w-0 flex-1 items-center gap-2 font-display text-lg font-semibold text-fg">
            <CitadelMark className="size-6" />
            GoatCitadel
          </div>
        }
      >
        <div className="grid min-w-0 gap-2">
          {onOpenProjects ? <DrawerWorkspace onChange={() => handoff(() => setScopeOpen(true))} /> : null}
          <NewConversationButton rail={rail} unsentSessionId={unsentSessionId} onDone={close} />
          {search ? (
            <button
              type="button"
              onClick={() => handoff(() => search(trigger.current))}
              className="flex min-h-11 items-center gap-3 rounded-md px-3 text-base font-medium text-fg hover:bg-raised"
            >
              <Search aria-hidden="true" className="size-4" /> Search
            </button>
          ) : null}
        </div>
        {onOpenProjects ? (
          <div className="mt-1 border-t border-line-subtle py-1">
            <ProjectNavigation
              rail={rail}
              projectOptions={projectOptions}
              onOpenProjects={onOpenProjects}
              onDone={close}
              inSheet
            />
          </div>
        ) : null}
        <ConversationListPanel
          onRetryHistory={onRetryHistory}
          rail={rail}
          projectOptions={projectOptions}
          inSheet
          onDone={close}
          messaging={messaging}
          shownSessionId={shownSessionId}
        />
        <nav aria-label="Other areas" className="mt-2 grid gap-0.5 border-t border-line-subtle pt-2">
          {MORE_DESTINATIONS.map(({ area, label, path, Icon }) => (
            <NativeOwnerLink
              key={area}
              scope={[messaging?.workspaceId, area]}
              href={path}
              onNavigate={close}
              className="flex min-h-11 w-full items-center gap-3 rounded-md px-3 text-base font-medium text-fg hover:bg-raised hover:no-underline"
            >
              <Icon aria-hidden="true" className="size-4" /> {label}
            </NativeOwnerLink>
          ))}
        </nav>
      </Sheet>
      {scopeOpen !== undefined ? (
        <ScopeSwitcher open={scopeOpen} onOpenChange={setScopeOpen} returnFocusRef={trigger} hideTrigger />
      ) : null}
    </>
  );
}
