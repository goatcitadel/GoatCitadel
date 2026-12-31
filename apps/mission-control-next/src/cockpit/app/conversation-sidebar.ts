import { createContext } from "react";

/**
 * The shell supplies placement only. Chat owns the current workspace's list, draft and actions,
 * including when the compact layout uses its own Conversations sheet instead.
 */
export const ConversationSidebar = createContext<{
  newChat: HTMLDivElement;
  history: HTMLDivElement;
} | null>(null);
/** Lets the navigation drawer open the same palette as the desktop shortcut. */
export const ConversationSearch = createContext<((trigger: HTMLButtonElement | null) => void) | null>(null);
