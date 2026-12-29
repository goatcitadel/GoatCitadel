import type { ChatSessionRecord } from "@goatcitadel/contracts";
import { useContext } from "react";
import { ConversationSidebar } from "../../app/conversation-sidebar";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { Menu, PanelRight } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { useCockpitTitleDetail } from "../../app/cockpit-title-detail";
import { ChatSessionOverflow, ChatSessionTitle } from "./ChatSessionControls";
import { SelectedThreadActivity } from "./SelectedThreadActivity";
import { useChatOutageRecovery } from "./use-chat-outage-recovery";
import { useModelLabel } from "../../data/use-model-label";
import { presentDelegationRunStatus } from "./chat-vocabulary";
import type { ChannelConversationContext } from "./channel-conversation";
import { ScopeLine } from "../../app/scope-line";
import { ChatHostStatus } from "./ChatHostStatus";

type ActiveSession = MissionThreadedRenderSurfaceInput["activeSessionSurfaceProps"];

/**
 * Title, conversations and session actions in one row. When the sidebar is collapsed the header opens the list
 * in a sheet. On phones an icon opens the sheet, and the actions menu
 * holds New conversation. An open build editor keeps its visible way back.
 */
export function ChatSessionHeader(props: Parameters<typeof ChatSessionHeaderRow>[0]) {
  return (
    <>
      <ChatSessionHeaderRow {...props} />
      <ChatHostStatus status={props.input.hostStatus} onRefresh={props.input.onRefreshChat} />
    </>
  );
}

function ChatSessionHeaderRow({
  input,
  active,
  session,
  channel,
  selectedSessionId,
  buildEditor,
  onOpenConversations,
  onReturnToSetup,
  conversationsOpen = false,
  approvalState,
  inspecting = false,
  onInspect,
  onFork,
}: {
  input: MissionThreadedRenderSurfaceInput;
  active: ActiveSession;
  session?: ChatSessionRecord;
  /** Set when the open conversation is held through a channel (Telegram, Slack, …). */
  channel?: ChannelConversationContext;
  selectedSessionId?: string;
  buildEditor: { open: boolean; onToggle: () => void } | null;
  /** Opens the conversations sheet when the sidebar isn't showing history. */
  onOpenConversations: () => void;
  onReturnToSetup?: () => void;
  conversationsOpen?: boolean;
  approvalState?: "pending" | "closed";
  /** Whether the Chat inspector is showing; Inspect is a toggle, not navigation. */
  inspecting?: boolean;
  onInspect: () => void;
  onFork?: () => void;
}) {
  // The "can't reach GoatCitadel" notice clears itself once the Gateway answers again.
  useChatOutageRecovery({
    streamError: active?.streamError,
    onDismissError: active?.onDismissError,
    onRefreshThread: active?.onRefreshThread,
  });
  useCockpitTitleDetail(active?.sessionTitle);
  const phone = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const sidebar = useContext(ConversationSidebar);
  const rail = input.sessionRail;
  const createConversation = () => void rail.onCreateSession();
  const title = (
    <ChatSessionTitle key={selectedSessionId} title={active?.sessionTitle ?? "Chat"} dock={input.contextDockProps} />
  );
  const conversationsTrigger = {
    "aria-haspopup": "dialog",
    "aria-expanded": conversationsOpen,
    disabled: rail.loading,
    onClick: onOpenConversations,
  } as const;
  const newConversation = (
    <Button
      size="sm"
      aria-label="New conversation"
      disabled={rail.creatingSession || rail.loading}
      onClick={createConversation}
    >
      New
    </Button>
  );
  // The build editor opens from the overflow menu; while it is open, the way back stays a visible button.
  const build = buildEditor?.open ? (
    <Button
      size="sm"
      className={phone ? "h-11 shrink-0 whitespace-nowrap px-3" : "whitespace-nowrap max-sm:h-11 max-sm:px-3"}
      aria-expanded
      aria-label="Back to conversation"
      onClick={buildEditor.onToggle}
    >
      <span className="max-sm:hidden">Back to conversation</span>
      <span aria-hidden="true" className="sm:hidden">
        Back
      </span>
    </Button>
  ) : null;
  // A channel conversation continues in a chat of its own, with its history copied. The action is the header's own
  // button above the phone width; the phone header keeps one row, so there it is the menu's fork item, renamed.
  const continueInNewChat =
    channel && onFork ? (
      <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={onFork}>
        Continue in a new chat
      </Button>
    ) : null;
  const overflow =
    active || buildEditor || phone ? (
      <ChatSessionOverflow
        key={selectedSessionId}
        sessionId={selectedSessionId ?? undefined}
        dock={active ? input.contextDockProps : null}
        onFork={onFork}
        forkLabel={phone && channel ? "Continue in a new chat" : undefined}
        onInspect={onInspect}
        onOpenBuildEditor={buildEditor && !buildEditor.open ? buildEditor.onToggle : undefined}
        phoneActions={
          phone
            ? {
                onNewConversation: createConversation,
                newConversationDisabled: rail.creatingSession || rail.loading,
                onReturnToSetup,
              }
            : undefined
        }
      />
    ) : null;

  if (phone)
    return (
      <header className="flex min-h-14 min-w-0 items-center gap-2 border-b border-line-subtle px-3 py-1">
        <IconButton
          {...conversationsTrigger}
          label="Conversations"
          icon={<Menu aria-hidden="true" className="size-5" />}
          className="size-11 shrink-0"
        />
        <div className="min-w-0 flex-1 [&_[data-tone]]:whitespace-normal">
          {title}
          <ScopeLine className="mt-0" />
          {approvalState ? null : <SelectedThreadActivity session={session} active={active} />}
        </div>
        {build}
        {overflow}
      </header>
    );

  return (
    <header className="flex min-h-14 items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <div className="min-w-0 max-w-full">{title}</div>
          {approvalState === "closed" ? null : <SelectedThreadActivity session={session} active={active} />}
        </div>
        <ScopeLine />
        <ChatHeaderSubtitle
          active={active}
          projectName={session?.projectName}
          channelLabel={channel?.channelLabel}
          loading={rail.loading}
        />
      </div>
      {!sidebar ? (
        <>
          <Button {...conversationsTrigger} size="sm">
            Conversations
          </Button>
          {newConversation}
        </>
      ) : null}
      {continueInNewChat}
      {active ? (
        <IconButton
          label="Inspect"
          aria-pressed={inspecting}
          icon={<PanelRight aria-hidden="true" className="size-4" />}
          className="hidden border border-line aria-pressed:border-accent aria-pressed:bg-sunken aria-pressed:text-fg md:inline-flex"
          onClick={onInspect}
        />
      ) : null}
      {build}
      {overflow}
    </header>
  );
}

/** Project, personality, model and run status. Nothing is shown rather than an unearned "ready". */
export function ChatHeaderSubtitle({
  active,
  projectName,
  channelLabel,
  loading,
}: {
  active: ActiveSession;
  projectName?: string | null;
  /** The channel a conversation is held through, when it is one. */
  channelLabel?: string;
  loading?: boolean;
}) {
  const hasModel = Boolean(active?.selectedProviderId && active?.selectedModel);
  const modelLabel = useModelLabel(active?.selectedProviderId, active?.selectedModel ?? undefined, hasModel, {
    showIdWhenUnnamed: false,
  });
  const parts = [
    channelLabel ? `via ${channelLabel}` : null,
    projectName,
    active?.activePersonality?.name,
    hasModel ? modelLabel : null,
    active?.delegationRun?.status ? `Run · ${presentDelegationRunStatus(active.delegationRun.status).label}` : null,
  ].filter(Boolean);
  const text = parts.length ? parts.join(" · ") : loading ? "Loading conversations…" : null;
  return text ? (
    <p title={text} className="hidden truncate text-xs text-fg-muted md:block">
      {text}
    </p>
  ) : null;
}
