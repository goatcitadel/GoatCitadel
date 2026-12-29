import { useEffect, useRef, useState, type FormEvent } from "react";
import { MoreHorizontal, Pencil } from "lucide-react";
import type { MissionThreadedContextDockProps } from "@goatcitadel/threaded-surface-core";
import { Button } from "../../ui/Button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../ui/Menu";

export function ChatSessionTitle({ title, dock }: { title: string; dock: MissionThreadedContextDockProps | null }) {
  const [renaming, setRenaming] = useState(false);
  const busy = dock?.sessionControlPending === "rename";
  // The rename box unmounts when it closes, so focus goes back to the button that opened it (U-GL-048).
  const renameButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (renaming || !returnFocus.current) return;
    returnFocus.current = false;
    renameButton.current?.focus({ preventScroll: true });
  }, [renaming]);
  const cancel = () => {
    dock?.onRenameTitleChange(title);
    returnFocus.current = true;
    setRenaming(false);
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dock?.renameTitle.trim() || busy) return;
    await dock.onRenameSession();
    returnFocus.current = true;
    setRenaming(false);
  };

  const heading = (
    <h1 title={title} className="min-w-0 truncate font-display text-lg font-semibold text-fg max-sm:text-xl">
      {title}
    </h1>
  );
  if (!dock) return heading;
  if (renaming)
    return (
      <form onSubmit={(event) => void save(event)} className="flex min-w-0 flex-wrap items-center gap-1">
        <h1 className="sr-only">{title}</h1>
        <label htmlFor="cockpit-chat-title" className="sr-only">
          Conversation title
        </label>
        <input
          id="cockpit-chat-title"
          autoFocus
          value={dock.renameTitle}
          maxLength={200}
          disabled={busy}
          onChange={(event) => dock.onRenameTitleChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            }
          }}
          className="min-h-8 min-w-0 flex-1 basis-36 rounded-md border border-line-control bg-canvas px-2 py-1 text-md text-fg max-sm:min-h-11 pointer-coarse:min-h-11"
        />
        <Button type="submit" size="sm" disabled={busy || !dock.renameTitle.trim()}>
          Save
        </Button>
        <Button type="button" size="sm" onClick={cancel} disabled={busy}>
          Cancel
        </Button>
      </form>
    );
  return (
    // The heading holds only the title; the rename button sits beside it, so the outline reads the title alone.
    <div className="flex min-w-0 items-center gap-1">
      {heading}
      <button
        ref={renameButton}
        type="button"
        aria-label="Rename conversation"
        onClick={() => {
          dock.onRenameTitleChange(title);
          setRenaming(true);
        }}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-sunken hover:text-accent focus-visible:bg-sunken focus-visible:text-accent max-sm:size-11 pointer-coarse:size-11"
      >
        <Pencil aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}

export function ChatSessionOverflow({
  dock,
  sessionId,
  onFork,
  forkLabel,
  onInspect,
  onOpenBuildEditor,
  phoneActions,
}: {
  dock: MissionThreadedContextDockProps | null;
  /** Route identity remains stable while the selected conversation's controls hydrate. */
  sessionId?: string;
  onFork?: () => void;
  /** Names the fork item when the header names that action differently (a channel conversation continues in a new chat). */
  forkLabel?: string;
  onInspect?: () => void;
  /** Present while the build editor is available and closed; the way back stays a visible header button. */
  onOpenBuildEditor?: () => void;
  /** On a phone the header keeps one row, with secondary actions in this menu. */
  phoneActions?: {
    onNewConversation: () => void;
    newConversationDisabled?: boolean;
    onReturnToSetup?: () => void;
  };
}) {
  if (!dock && !onOpenBuildEditor && !phoneActions) return null;
  // Archive acts at once (CH-R08): the conversation stays recoverable in Archived.
  // Radix gives the menu Escape, arrow keys and focus return; the bare <details> it replaces had none.
  return (
    <>
      <Menu scopeKey={sessionId ?? dock?.selectedSession.sessionId ?? ""}>
        <MenuTrigger
          aria-label="Conversation actions"
          className="inline-flex min-h-8 shrink-0 items-center rounded-md border border-line px-2 text-sm text-fg-secondary hover:border-accent max-sm:min-h-11 max-sm:min-w-11 max-sm:justify-center"
        >
          <MoreHorizontal aria-hidden="true" className="size-4" />
        </MenuTrigger>
        <MenuContent align="end">
          {phoneActions ? (
            <>
              <MenuItem
                className="max-sm:min-h-11"
                disabled={phoneActions.newConversationDisabled}
                onSelect={phoneActions.onNewConversation}
              >
                New conversation
              </MenuItem>
              {phoneActions.onReturnToSetup ? (
                <MenuItem className="max-sm:min-h-11" onSelect={phoneActions.onReturnToSetup}>
                  Return to setup
                </MenuItem>
              ) : null}
            </>
          ) : null}
          {onOpenBuildEditor ? (
            <MenuItem className="max-sm:min-h-11" onSelect={onOpenBuildEditor}>
              Open code workbench
            </MenuItem>
          ) : null}
          {dock && onInspect ? (
            <MenuItem className="max-sm:min-h-11 md:hidden" onSelect={onInspect}>
              Inspect conversation
            </MenuItem>
          ) : null}
          {dock ? (
            <ChatSessionMenuItems
              dock={dock}
              onFork={onFork}
              forkLabel={forkLabel}
              onArchive={() => void dock.onToggleArchiveSession().catch(() => undefined)}
            />
          ) : null}
        </MenuContent>
      </Menu>
    </>
  );
}

function ChatSessionMenuItems({
  dock,
  onFork,
  forkLabel,
  onArchive,
}: {
  dock: MissionThreadedContextDockProps;
  onFork?: () => void;
  forkLabel?: string;
  onArchive: () => void;
}) {
  const archived = Boolean(dock.selectedSession.archivedAt);
  const archivePending = dock.sessionControlPending === "archive";
  return (
    <>
      {/* A renamed fork item (a channel conversation's "Continue in a new chat") waits for a turn instead of dimming. */}
      {forkLabel && !onFork ? null : (
        <MenuItem className="max-sm:min-h-11" disabled={!onFork} onSelect={() => onFork?.()}>
          {forkLabel ?? "New conversation from latest message"}
        </MenuItem>
      )}
      <MenuItem
        className="max-sm:min-h-11"
        disabled={Boolean(dock.sessionControlPending)}
        onSelect={() => void dock.onTogglePinSession()}
      >
        {dock.selectedSession.pinned ? "Unpin conversation" : "Pin conversation"}
      </MenuItem>
      <MenuItem
        className="max-sm:min-h-11"
        disabled={Boolean(dock.sessionControlPending)}
        onSelect={dock.onDeleteSession}
      >
        Delete conversation…
      </MenuItem>
      <MenuItem className="max-sm:min-h-11" onSelect={() => dock.onExportSnapshot()}>
        Export conversation
      </MenuItem>
      <MenuItem className="max-sm:min-h-11" disabled={archivePending} onSelect={onArchive}>
        {archived ? "Restore conversation" : "Archive conversation"}
      </MenuItem>
    </>
  );
}
