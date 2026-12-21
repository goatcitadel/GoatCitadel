import { useState, type KeyboardEvent } from "react";
import type { ComposerProps } from "./ChatTextComposer.types";
import { isImeEnter } from "./ime";

/** Dismissing suggestions applies only to this session and draft, until the next edit. */
export function useComposerSuggestions(props: ComposerProps): {
  slashDismissed: boolean;
  commandSuggestions: ComposerProps["commandSuggestions"];
  ownsSuggestions: boolean;
  dismissPalette: () => void;
  changeDraft: (value: string) => void;
  paletteHandlesKey: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
} {
  const { draft, selectedSessionId, composerPalette } = props;
  const [dismissed, setDismissed] = useState<Pick<ComposerProps, "selectedSessionId" | "draft"> | null>(null);
  const slashDismissed =
    !composerPalette?.globalOpen && dismissed?.draft === draft && dismissed.selectedSessionId === selectedSessionId;
  const commandSuggestions = slashDismissed ? [] : props.commandSuggestions;
  // While the global palette is open, its search input owns the suggestions listbox.
  const ownsSuggestions = !composerPalette?.globalOpen && commandSuggestions.length > 0;

  const dismissPalette = () => {
    if (composerPalette?.globalOpen) composerPalette.onClose();
    setDismissed({ selectedSessionId, draft });
    props.composerRef.current?.focus();
  };
  const changeDraft = (value: string) => {
    setDismissed(null);
    props.onDraftChange(value);
  };
  const paletteHandlesKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!isImeEnter(event)) {
      if (slashDismissed) {
        // Keep draft recall and the controller's Shift+Tab planning shortcut available.
        if (!props.commandSuggestions.length) return false;
        if (event.key === "Tab" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) return false;
        // Hidden rows must not take navigation keys or swallow Escape meant to stop a stream.
        return ["ArrowDown", "ArrowUp", "Tab", "Escape"].includes(event.key);
      }
      if (event.key === "Escape" && (ownsSuggestions || composerPalette?.globalOpen || composerPalette?.loading)) {
        event.preventDefault();
        dismissPalette();
        return true;
      }
    }
    return Boolean(composerPalette?.globalOpen);
  };

  return { slashDismissed, commandSuggestions, ownsSuggestions, dismissPalette, changeDraft, paletteHandlesKey };
}
